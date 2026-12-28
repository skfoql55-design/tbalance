import { useState, useEffect, useRef, useCallback, useMemo } from "react";
import { BarChart, Bar, LineChart, Line, XAxis, YAxis, CartesianGrid, Tooltip, Legend, ResponsiveContainer, ComposedChart } from "recharts";
import { db } from "./firebase";
import { doc, getDoc, setDoc, deleteDoc, getDocs, collection } from "firebase/firestore";
import { storage } from "./firebase";
import { ref, uploadBytes, getDownloadURL, deleteObject } from "firebase/storage";
import { parseOrderText, makeOrderXlsx, applyExtras, checkOrder } from "./orderXlsx";
import { readRosterImage, readLayerTexts, getKey, setKey, explain } from "./readRoster";

/* ═══════════════════════════════════════════════════════
   GLOBAL HELPERS — Firebase Firestore 기반
═══════════════════════════════════════════════════════ */
const COLL = "storage";

/* ── IndexedDB 헬퍼 (디자인툴 대용량 저장용) ── */
const _IDB_NAME = "tbalance_design";
const _IDB_VER  = 1;
const _idbOpen  = () => new Promise((res, rej) => {
  const req = indexedDB.open(_IDB_NAME, _IDB_VER);
  req.onupgradeneeded = e => e.target.result.createObjectStore("kv");
  req.onsuccess  = e => res(e.target.result);
  req.onerror    = e => rej(e.target.error);
});
const idbSet = async (key, value) => {
  const db = await _idbOpen();
  return new Promise((res, rej) => {
    const tx = db.transaction("kv", "readwrite");
    tx.objectStore("kv").put(value, key);
    tx.oncomplete = res; tx.onerror = e => rej(e.target.error);
  });
};
const idbGet = async (key) => {
  const db = await _idbOpen();
  return new Promise((res, rej) => {
    const tx = db.transaction("kv", "readonly");
    const req = tx.objectStore("kv").get(key);
    req.onsuccess = e => res(e.target.result ?? null);
    req.onerror   = e => rej(e.target.error);
  });
};
const idbDel = async (key) => {
  const db = await _idbOpen();
  return new Promise((res, rej) => {
    const tx = db.transaction("kv", "readwrite");
    tx.objectStore("kv").delete(key);
    tx.oncomplete = res; tx.onerror = e => rej(e.target.error);
  });
};
const idbKeys = async (prefix) => {
  const db = await _idbOpen();
  return new Promise((res, rej) => {
    const tx = db.transaction("kv", "readonly");
    const req = tx.objectStore("kv").getAllKeys();
    req.onsuccess = e => res((e.target.result||[]).filter(k=>k.startsWith(prefix)));
    req.onerror   = e => rej(e.target.error);
  });
};

// 저장 실패를 화면에 알림 (조용히 사라지는 것 방지)
let _failAt = 0;
const notifyFail = (msg) => {
  console.error(msg);
  if (Date.now() - _failAt < 4000) return;
  _failAt = Date.now();
  const el = document.createElement("div");
  el.textContent = "⚠️ " + msg;
  el.style.cssText = "position:fixed;top:16px;left:50%;transform:translateX(-50%);background:#b91c1c;color:#fff;padding:12px 20px;border-radius:10px;font-size:13px;font-weight:600;z-index:99999;box-shadow:0 4px 24px rgba(0,0,0,.5);max-width:90vw";
  document.body.appendChild(el);
  setTimeout(() => el.remove(), 6000);
};
const MAX_DOC = 1000000; // Firestore 문서 1개 한도(1MB)
const sv = async (k, v) => {
  try {
    const value = JSON.stringify(v);
    if (value.length > MAX_DOC) throw new Error("용량 초과(1MB)");
    await setDoc(doc(db, COLL, k.replace(/[:/]/g, "_")), { value });
    return true;
  } catch(e) {
    notifyFail(`저장 실패 (${k}): ${e.message||e.code}. 이 변경은 새로고침하면 사라집니다.`);
    return false;
  }
};
const ld = async (k, d) => {
  try {
    const snap = await getDoc(doc(db, COLL, k.replace(/[:/]/g, "_")));
    if (snap.exists()) return JSON.parse(snap.data().value);
    return d;
  } catch(e) { return d; }
};

// 저장소 전체(시안·목업·글꼴·주문·재고)를 파일 하나로 내려받음. 한 줄로 이어 붙이면 너무 커서 조각으로 Blob을 만듦
const backupAll = async () => {
  const snap=await getDocs(collection(db,COLL)), parts=[`{"savedAt":${JSON.stringify(new Date().toISOString())},"docs":{`];
  snap.docs.forEach((d,i)=>parts.push(`${i?",":""}${JSON.stringify(d.id)}:${JSON.stringify(d.data().value)}`));
  parts.push("}}");
  const a=document.createElement("a"); a.href=URL.createObjectURL(new Blob(parts,{type:"application/json"}));
  a.download=`tbalance-backup-${new Date().toISOString().slice(0,10)}.json`; a.click(); setTimeout(()=>URL.revokeObjectURL(a.href),60000);
  return snap.size;
};
// 백업 파일에는 있는데 지금 저장소에 없는(지워진) 것만 되살림. 지금 있는 것은 덮어쓰지 않음
const restoreMissing = async file => {
  const docs=JSON.parse(await file.text()).docs, have=new Set((await getDocs(collection(db,COLL))).docs.map(d=>d.id));
  const lost=Object.keys(docs).filter(id=>!have.has(id));
  if(!lost.length){ alert("지워진 자료가 없어요. 지금 저장소에 백업의 모든 항목이 그대로 있습니다."); return 0; }
  if(!window.confirm(`백업에는 있는데 지금은 없는 자료가 ${lost.length}개 있어요.\n\n${lost.slice(0,8).join("\n")}${lost.length>8?"\n…":""}\n\n이 ${lost.length}개를 되살릴까요? (지금 있는 자료는 건드리지 않아요)`)) return 0;
  for(const id of lost) await setDoc(doc(db,COLL,id),{value:docs[id]});
  return lost.length;
};

// Firebase Storage 이미지 업로드
const uploadImage = async (file, path) => {
  try {
    if(file.size > 20 * 1024 * 1024) throw new Error("20MB 초과");
    const storageRef = ref(storage, path);
    await uploadBytes(storageRef, file);
    return await getDownloadURL(storageRef);
  } catch(e) {
    console.warn("Storage 업로드 실패 → Firestore 저장용으로 축소", e.code||e);
    return shrinkImage(file, 1600);
  }
};

// 이미지를 줄여서 data URL로 (Firestore 문서 1MB 한도 안에 들어가게). webp는 투명 배경 유지.
const shrinkImage = (file, max) => new Promise((res, rej) => {
  const img = new Image();
  const u = URL.createObjectURL(file);
  img.onload = () => {
    const k = Math.min(1, max / Math.max(img.width, img.height));
    const c = document.createElement("canvas");
    c.width = Math.round(img.width * k); c.height = Math.round(img.height * k);
    c.getContext("2d").drawImage(img, 0, 0, c.width, c.height);
    URL.revokeObjectURL(u);
    res(c.toDataURL("image/webp", 0.85));
  };
  img.onerror = rej;
  img.src = u;
});

// 목록 안의 data URL 이미지를 개별 문서로 분리 저장 (목록 문서가 1MB를 넘지 않게)
const _imgCache = new Map();
const packImgs = (arr, field, prefix, idOf) => Promise.all((arr||[]).map(async x => {
  const v = x[field];
  if (typeof v !== "string" || !v.startsWith("data:")) return x;
  const key = `${prefix}:${idOf(x)}`;
  if (_imgCache.get(key) !== v) {
    if (!(await sv(key, v))) return { ...x, [field]: "" };
    _imgCache.set(key, v);
  }
  return { ...x, [field]: "fsimg:" + key };
}));
const unpackImgs = (arr, field) => Promise.all((arr||[]).map(async x => {
  const v = x[field];
  if (typeof v !== "string" || !v.startsWith("fsimg:")) return x;
  const key = v.slice(6);
  const d = await ld(key, "");
  _imgCache.set(key, d);
  return { ...x, [field]: d };
}));

// 큰 파일(폰트)을 Firestore 문서 여러 개로 나눠 저장 — 어느 컴퓨터에서나 불러올 수 있게
const _CH = 700000;
const fileSave = async (key, buf) => {
  const u = new Uint8Array(buf); let s = "";
  for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode.apply(null, u.subarray(i, i + 0x8000));
  const b64 = btoa(s);
  const n = Math.ceil(b64.length / _CH);
  for (let i = 0; i < n; i++) {
    if (!(await sv(`${key}:${i}`, b64.slice(i * _CH, (i + 1) * _CH)))) throw new Error("파일 저장 실패");
  }
  return n;
};
const fileLoad = async (key, n) => {
  const parts = await Promise.all(Array.from({ length: n }, (_, i) => ld(`${key}:${i}`, null)));
  if (parts.some(p => p == null)) return null;
  const b = atob(parts.join(""));
  const u = new Uint8Array(b.length);
  for (let i = 0; i < b.length; i++) u[i] = b.charCodeAt(i);
  return u.buffer;
};
const fileDel = (key, n) => Promise.all(Array.from({ length: n||0 }, (_, i) =>
  deleteDoc(doc(db, COLL, `${key}:${i}`.replace(/[:/]/g, "_"))).catch(()=>{})));

// 일러스트에서 옮긴 시안(레이어 id가 A로 시작)은 포토샵 원본보다 아래에 들어가 있어서, 열 때 한 번 올려 줌. up 표시가 있으면 이미 올린 것
const loadDesign = async k => {
  const d=await loadShifted(k);
  return d?.layers?.length ? {...d,layers:(await Promise.all(d.layers.map(splitRows))).flat()} : d;
};
// 로고·이름·큰 로고가 한 장으로 붙은 그림을 빈 가로줄 기준으로 줄별 그림으로 나눔. 한 줄짜리는 그대로라서 여러 번 돌려도 같음
// ponytail: 빈 줄만 보고 나눔. 줄 사이가 붙어 있거나 옆으로 나란한 그림은 못 나눔 → 그때는 원본에서 따로 내보내야 함
const splitRows = async l => {
  if(l.type!=="logo" || !(l.height>=60) || !/^data:image\/(png|webp)/.test(l.src||"")) return l;
  const img=new Image(); img.src=l.src; await img.decode().catch(()=>{});
  const W=img.naturalWidth, H=img.naturalHeight; if(!W||!H) return l;
  const cv=document.createElement("canvas"); cv.width=W; cv.height=H;
  const ctx=cv.getContext("2d",{willReadFrequently:true}); ctx.drawImage(img,0,0);
  const px=ctx.getImageData(0,0,W,H).data, ink=y=>{ for(let x=0;x<W;x++) if(px[(y*W+x)*4+3]>24) return true; return false; };
  const ext=([y0,y1])=>{ let x0=W,x1=0; for(let y=y0;y<y1;y++) for(let x=0;x<W;x++) if(px[(y*W+x)*4+3]>24){ if(x<x0)x0=x; if(x>x1)x1=x; } return x1-x0+1; };
  let bands=[], s=-1;
  for(let y=0;y<=H;y++){ const on=y<H&&ink(y); if(on&&s<0) s=y; if(!on&&s>=0){ bands.push([s,y]); s=-1; } }
  // 글자 안의 좁은 틈(ㅎ·i 같은)은 줄 사이가 아니라서 다시 붙임: 틈이 화면 4px 또는 위아래 줄 높이의 30%보다 좁으면 한 줄
  const k=l.height/H;
  for(let i=1;i<bands.length;){ const [a,b]=[bands[i-1],bands[i]], gap=b[0]-a[1];
    const h=Math.min(a[1]-a[0],b[1]-b[0]), wa=ext(a), wb=ext(b);
    // 로고 위에 뜬 점처럼 폭이 훨씬 좁은 조각이 가까이 있으면 같은 그림의 일부
    if(gap*k<Math.max(4,.3*h*k) || (gap<h && Math.min(wa,wb)<.4*Math.max(wa,wb))){ bands.splice(i-1,2,[a[0],b[1]]); i=Math.max(1,i-1); } else i++; }
  if(bands.length<2) return l;
  return bands.map(([y0,y1],i)=>{
    let x0=W, x1=0;
    for(let y=y0;y<y1;y++) for(let x=0;x<W;x++) if(px[(y*W+x)*4+3]>24){ if(x<x0) x0=x; if(x>x1) x1=x; }
    const c=document.createElement("canvas"); c.width=x1-x0+1; c.height=y1-y0;
    c.getContext("2d").drawImage(cv,x0,y0,c.width,c.height,0,0,c.width,c.height);
    return {...l,id:`${l.id}_${i}`,src:c.toDataURL("image/webp",.95),x:l.x+x0*l.width/W,y:l.y+y0*k,width:c.width*l.width/W,height:c.height*k};
  });
};
// 그림 레이어에 색(tint)·외곽선을 입힌 그림을 만듦. 원본 src 는 그대로 두고 화면·내보내기 때만 입힘. p = 외곽선 두께 ÷ 레이어 너비
// ponytail: 색은 그림 전체를 한 가지 색으로 칠함(여러 색 로고는 색이 합쳐짐), 외곽선은 24방향으로 찍어 만듦
const paintCache = new Map();
const paintLogo = async (src,tint,sc,p) => {
  const key=[tint||"",p?sc:"",p||0,src].join("|");
  if(paintCache.has(key)) return paintCache.get(key);
  const img=new Image(); img.src=src; await img.decode();
  const k=Math.min(1,1200/img.naturalWidth), w=Math.round(img.naturalWidth*k), h=Math.round(img.naturalHeight*k), pad=Math.ceil(w*p);
  const fill=color=>{ const c=document.createElement("canvas"); c.width=w; c.height=h; const x=c.getContext("2d"); x.drawImage(img,0,0,w,h); x.globalCompositeOperation="source-in"; x.fillStyle=color; x.fillRect(0,0,w,h); return c; };
  const c=document.createElement("canvas"); c.width=w+2*pad; c.height=h+2*pad; const x=c.getContext("2d");
  if(pad){ const o=fill(sc); for(let r=pad;r>0;r-=Math.max(1,pad/3)) for(let i=0;i<24;i++) x.drawImage(o,pad+Math.cos(i*Math.PI/12)*r,pad+Math.sin(i*Math.PI/12)*r); }
  x.drawImage(tint?fill(tint):img,pad,pad,w,h);
  const out={cv:c,url:c.toDataURL(),pad:pad/w};
  if(paintCache.size>80) paintCache.clear();
  paintCache.set(key,out); return out;
};
const logoPaint = l => l.tint||l.strokeWidth>0 ? paintLogo(l.src,l.tint,l.strokeColor||"#000000",(l.strokeWidth||0)/l.width) : null;
// 그림에서 실제로 보이는 부분의 범위를 0~1 비율 [왼쪽,위,오른쪽,아래]로. 같은 그림은 한 번만 잼
const inkCache = new Map();
const inkBox = async src => {
  if(inkCache.has(src)) return inkCache.get(src);
  let box=[0,0,1,1];
  try{
    const img=new Image(); img.src=src; await img.decode();
    const W=Math.min(200,img.naturalWidth), H=Math.max(1,Math.round(img.naturalHeight*W/img.naturalWidth)), c=document.createElement("canvas"); c.width=W; c.height=H;
    const x=c.getContext("2d",{willReadFrequently:true}); x.drawImage(img,0,0,W,H);
    const d=x.getImageData(0,0,W,H).data; let l=W,t=H,r=-1,b=-1;
    for(let y=0;y<H;y++) for(let q=0;q<W;q++) if(d[(y*W+q)*4+3]>24){ if(q<l)l=q; if(q>r)r=q; if(y<t)t=y; if(y>b)b=y; }
    if(r>=0) box=[l/W,t/H,(r+1)/W,(b+1)/H];
  }catch(e){}
  inkCache.set(src,box); return box;
};
const loadShifted = async k => {
  const d=await ld(`ds:cust:${k}`,null), ls=d?.layers;
  if(!ls?.length || String(ls[0].id)[0]!=="A" || ls[0].up) return d;
  // 3줄은 16, 나머지는 29 올리고, 그래도 낮으면 포토샵 시안 범위(윗줄 110)까지 올림. 로고 파일·발매트는 등판이 아니라서 그대로
  const top=Math.min(...ls.map(l=>l.box?l.box.y:l.y));
  const dy=top>=100&&top<400&&!/로고파일|발매트/.test(d.custName||k) ? Math.min(ls.length===3?-16:-29,110-top) : 0;
  return {...d,layers:ls.map(l=>l.box?{...l,up:1,box:{...l.box,y:l.box.y+dy}}:{...l,up:1,y:l.y+dy})};
};
const gid = () => Date.now().toString(36)+Math.random().toString(36).slice(2,5);
const td  = () => new Date().toISOString().slice(0,10);
const fmt = n => Number(n||0).toLocaleString("ko-KR");
const won = n => fmt(n)+"원";

// CSV 내보내기
const exportCSV = (filename, headers, rows) => {
  const BOM = "\uFEFF";
  const lines = [headers.join(","), ...rows.map(r => r.map(c => `"${String(c??"-").replace(/"/g,'""')}"`).join(","))];
  const blob = new Blob([BOM + lines.join("\n")], { type: "text/csv;charset=utf-8;" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a"); a.href = url; a.download = filename;
  a.click(); URL.revokeObjectURL(url);
};

/* ═══════════════════════════════════════════════════════
   CONSTANTS
═══════════════════════════════════════════════════════ */
const NAV_ITEMS = [
  { id:"grouporders",icon:"🚚", label:"단체복 주문 현황" },
  { id:"calendar",  icon:"📅", label:"납기일 캘린더" },
  { id:"design",    icon:"🎨", label:"등판 시안 제작" },
  { id:"inventory", icon:"📦", label:"재고 관리" },
  { id:"sales",     icon:"📊", label:"매출 관리" },
  { id:"orders",    icon:"📋", label:"주문·명단 관리" },
  { id:"crm",       icon:"🏢", label:"거래처 관리" },
  { id:"payments",  icon:"💳", label:"입금 확인" },
  { id:"invoices",  icon:"🧾", label:"세금계산서" },
  { id:"messages",  icon:"💬", label:"메시지 템플릿" },
];
const SIZES = ["75","80","85","90","95","100","105","110","115","120"];
const EQUIP_CATS = ["라켓","러버","공","가방","의류","기타용품"];
const PAY_METHODS = ["계좌이체","카드","현금","카카오페이","네이버페이","기타"];
const CUST_TYPES  = ["동호회","개인","대리점","학교/기관","기타"];
const REGIONS     = ["서울","경기","인천","부산","대구","대전","광주","울산","강원","충북","충남","전북","전남","경북","경남","제주","기타"];
const MONTHS      = ["1월","2월","3월","4월","5월","6월","7월","8월","9월","10월","11월","12월"];
const STATUS_FLOW = [
  { key:"consulting", label:"상담중",   color:"#6b7280", bg:"#ffffff" },
  { key:"confirmed",  label:"시안확정", color:"#d97706", bg:"#fef3c7" },
  { key:"roster",     label:"명단접수", color:"#3b82f6", bg:"#dbeafe" },
  { key:"producing",  label:"제작중",   color:"#8b5cf6", bg:"#f5f3ff" },
  { key:"shipping",   label:"배송중",   color:"#06b6d4", bg:"#164e63" },
  { key:"done",       label:"완료",     color:"#059669", bg:"#d1fae5" },
];
const DEFAULT_TPLS = [
  { id:"t1", title:"배송 지연 안내",    category:"배송", body:"안녕하세요, {거래처}님!\n주문하신 상품이 {날짜}까지 배송이 지연될 예정입니다.\n불편을 드려 진심으로 사과드립니다. 감사합니다. 🏓" },
  { id:"t2", title:"재고 품절 안내",    category:"재고", body:"안녕하세요, {거래처}님!\n주문하신 상품이 일시 품절 상태입니다.\n입고 예정일 {날짜}에 즉시 연락드리겠습니다. 감사합니다." },
  { id:"t3", title:"배송 완료 안내",    category:"배송", body:"안녕하세요, {거래처}님!\n주문하신 상품이 발송되었습니다.\n송장번호: {송장번호}\n감사합니다! 🏓" },
  { id:"t4", title:"입금 확인 요청",    category:"결제", body:"안녕하세요, {거래처}님!\n주문 금액 {금액}원의 입금이 아직 확인되지 않았습니다.\n확인 부탁드립니다. 감사합니다." },
  { id:"t5", title:"제작 완료·출고",    category:"제작", body:"안녕하세요, {거래처}님!\n등판 제작이 완료되어 오늘 출고 예정입니다.\n총 금액: {금액}원 감사합니다! 🏓" },
  { id:"t6", title:"이벤트·신상품 안내",category:"공지", body:"안녕하세요, {거래처}님!\n신규 유니폼 출시 소식을 알려드립니다.\n{내용}\n문의는 언제든지 연락 주세요. 감사합니다! 🏓" },
];
const BUILTIN_FONTS = [
  { name:"프리텐다드 Black", value:"'Pretendard-Black'", weight:"400" },
  { name:"프리텐다드 ExtraBold", value:"'Pretendard-ExtraBold'", weight:"400" },
  { name:"프리텐다드 Bold", value:"'Pretendard-Bold'", weight:"400" },
  { name:"프리텐다드 SemiBold", value:"'Pretendard-SemiBold'", weight:"400" },
  { name:"나눔스퀘어 ExtraBold", value:"'NanumSquareEB'", weight:"400" },
  { name:"나눔스퀘어 Bold", value:"'NanumSquareB'", weight:"400" },
  { name:"에스코어드림 9 Black", value:"'S-CoreDream-9Black'", weight:"400" },
  { name:"에스코어드림 8 Heavy", value:"'S-CoreDream-8Heavy'", weight:"400" },
  { name:"에스코어드림 7 ExtraBold", value:"'S-CoreDream-7ExtraBold'", weight:"400" },
  { name:"에스코어드림 6 Bold", value:"'S-CoreDream-6Bold'", weight:"400" },
  { name:"페이퍼로지 9 Black", value:"'Paperlogy-9Black'", weight:"400" },
  { name:"페이퍼로지 8 ExtraBold", value:"'Paperlogy-8ExtraBold'", weight:"400" },
  { name:"페이퍼로지 7 Bold", value:"'Paperlogy-7Bold'", weight:"400" },
  { name:"페이퍼로지 6 SemiBold", value:"'Paperlogy-6SemiBold'", weight:"400" },
  { name:"G마켓 산스 Bold", value:"'GmarketSansBold'", weight:"400" },
  { name:"G마켓 산스 Medium", value:"'GmarketSansMedium'", weight:"400" },
  { name:"태나다체", value:"'Tenada'", weight:"400" },
  { name:"주아체", value:"'BMJUA'", weight:"400" },
  { name:"강원교육튼튼체", value:"'GangwonEduPowerExtraBoldA'", weight:"400" },
  { name:"여기어때 잘난체", value:"'yg-jalnan'", weight:"400" },
  { name:"어그로체 Bold", value:"'SBAggroB'", weight:"400" },
  { name:"솔뫼 김대건체", value:"'kdg_Medium'", weight:"400" },
  { name:"검은고딕", value:"'Black Han Sans',sans-serif", weight:"400" },
  { name:"Anton", value:"'Anton',sans-serif", weight:"400" },
  { name:"나눔고딕 ExtraBold", value:"'Nanum Gothic',sans-serif", weight:"800" },
  { name:"본고딕 Black",   value:"'Noto Sans KR',sans-serif", weight:"900" },
  { name:"Impact",         value:"Impact,'Arial Black'",      weight:"400" },
  { name:"Arial Black",    value:"'Arial Black',sans-serif",  weight:"900" },
  { name:"Georgia",        value:"Georgia,serif",             weight:"400" },
];

/* ═══════════════════════════════════════════════════════
   MOBILE HELPERS
═══════════════════════════════════════════════════════ */
function useIsMobile() {
  const [mob, setMob] = useState(() => window.innerWidth < 768);
  useEffect(() => {
    const fn = () => setMob(window.innerWidth < 768);
    window.addEventListener("resize", fn);
    return () => window.removeEventListener("resize", fn);
  }, []);
  return mob;
}

// inject global mobile CSS once
if (!document.getElementById("tb-mobile-css")) {
  const s = document.createElement("style");
  s.id = "tb-mobile-css";
  s.textContent = `
    * { -webkit-tap-highlight-color: transparent; box-sizing: border-box; }
    input, select, textarea { font-size: 16px !important; }
    ::-webkit-scrollbar { width: 3px; height: 3px; }
    .tb-scroll-x { overflow-x: auto; -webkit-overflow-scrolling: touch; }
    @media (max-width: 767px) {
      .tb-hide-mobile { display: none !important; }
      .tb-full-modal { width: 100vw !important; max-width: 100vw !important; height: 100vh !important; max-height: 100vh !important; border-radius: 0 !important; }
    }
    @media (min-width: 768px) {
      .tb-hide-desktop { display: none !important; }
    }
    @keyframes tibot-bounce { 0%,60%,100%{transform:translateY(0);opacity:.4} 30%{transform:translateY(-6px);opacity:1} }
    @keyframes tibot-fadein { from{opacity:0;transform:translateY(10px) scale(.97)} to{opacity:1;transform:translateY(0) scale(1)} }
    @keyframes tibot-msgslide { from{opacity:0;transform:translateY(6px)} to{opacity:1;transform:translateY(0)} }
    @keyframes tibot-pulse { 0%,100%{opacity:1} 50%{opacity:.3} }
    @keyframes tibot-fab-pop { 0%{transform:scale(.8);opacity:0} 100%{transform:scale(1);opacity:1} }
    .tibot-window { animation: tibot-fadein .22s cubic-bezier(.34,1.56,.64,1); }
    .tibot-msg    { animation: tibot-msgslide .2s ease; }
    .tibot-fab    { animation: tibot-fab-pop .3s cubic-bezier(.34,1.56,.64,1); }
  `;
  document.head.appendChild(s);
}

/* ═══════════════════════════════════════════════════════
   ROOT APP
═══════════════════════════════════════════════════════ */
export default function App() {
  const [user, setUser]   = useState(null);
  const [ready, setReady] = useState(false);

  useEffect(() => {
    (async () => {
      const u = await ld("auth:user", null);
      setUser(u); setReady(true);
    })();
  }, []);

  const login  = async (u) => { setUser(u); await sv("auth:user", u); };
  const logout = async ()  => { setUser(null); await sv("auth:user", null); };

  if (!ready) return <Loading />;
  if (!user)  return <LoginScreen onLogin={login} />;
  return <MainApp user={user} onLogout={logout} />;
}

/* ═══════════════════════════════════════════════════════
   LOADING
═══════════════════════════════════════════════════════ */
function Loading() {
  return (
    <div style={{display:"flex",flexDirection:"column",alignItems:"center",justifyContent:"center",height:"100vh",background:"#f3f4f6",color:"#6b7280",gap:12}}>
      <div style={{fontSize:32}}>🏓</div>
      <div style={{fontSize:14}}>로딩 중...</div>
    </div>
  );
}

/* ═══════════════════════════════════════════════════════
   LOGIN SCREEN  (카카오 실제 연동)
═══════════════════════════════════════════════════════ */

// 카카오 SDK 동적 로드
const KAKAO_JS_KEY = "349e73eae2fbba62ebfd4369f85b7c2b";
function loadKakaoSDK() {
  return new Promise((resolve, reject) => {
    if (window.Kakao) {
      if (!window.Kakao.isInitialized()) window.Kakao.init(KAKAO_JS_KEY);
      resolve(); return;
    }
    const s = document.createElement("script");
    s.src = "https://developers.kakao.com/sdk/js/kakao.js";
    s.onload = () => {
      if (window.Kakao && !window.Kakao.isInitialized()) window.Kakao.init(KAKAO_JS_KEY);
      resolve();
    };
    s.onerror = () => reject(new Error("SDK load failed"));
    document.head.appendChild(s);
  });
}

function LoginScreen({ onLogin }) {
  const [step, setStep]       = useState("main");
  const [phone, setPhone]     = useState("");
  const [code, setCode]       = useState("");
  const [loading, setLoading] = useState(false);
  const [err, setErr]         = useState("");
  const mockCode = "1234";

  useEffect(() => { loadKakaoSDK(); }, []);

  const sendCode = () => {
    if (!phone.trim()) { setErr("전화번호를 입력해주세요."); return; }
    setLoading(true); setErr("");
    setTimeout(() => { setLoading(false); setStep("code"); }, 1200);
  };

  const verify = () => {
    if (code !== mockCode) { setErr("인증번호가 올바르지 않습니다. (데모: 1234)"); return; }
    setLoading(true);
    setTimeout(() => {
      onLogin({ name:"직원", phone, loginAt: new Date().toISOString(), avatar:"👤" });
      setLoading(false);
    }, 800);
  };

  const kakaoLogin = async () => {
    setLoading(true); setErr("");
    try {
      await loadKakaoSDK();
      window.Kakao.Auth.login({
        success: async (authObj) => {
          try {
            window.Kakao.API.request({
              url: "/v2/user/me",
              success: (res) => {
                const profile = res.kakao_account?.profile;
                const name = profile?.nickname || "카카오 사용자";
                const avatar = profile?.profile_image_url || "🟡";
                onLogin({ name, avatar, phone: "", loginAt: new Date().toISOString(), provider: "kakao", kakaoId: res.id });
                setLoading(false);
              },
              fail: () => {
                onLogin({ name: "카카오 사용자", avatar: "🟡", phone: "", loginAt: new Date().toISOString(), provider: "kakao" });
                setLoading(false);
              }
            });
          } catch(e) {
            setErr("사용자 정보를 가져오지 못했습니다."); setLoading(false);
          }
        },
        fail: (err) => {
          console.error(err);
          setErr("카카오 로그인에 실패했습니다. 다시 시도해주세요.");
          setLoading(false);
        }
      });
    } catch(e) {
      setErr("카카오 SDK 로드 실패. 잠시 후 다시 시도해주세요.");
      setLoading(false);
    }
  };

  return (
    <div style={LS.bg}>
      <div style={LS.card}>
        <div style={LS.logoArea}>
          <div style={LS.logoIcon}>🏓</div>
          <div style={LS.logoText}>티밸런스 관리 시스템</div>
          <div style={LS.logoSub}>단체복 주문 · 재고 · 매출 · 거래처 통합 관리</div>
        </div>
        {step === "main" && (
          <div style={LS.form}>
            <button onClick={kakaoLogin} disabled={loading} style={LS.kakaoBtn}>
              {loading ? <span>로그인 중...</span> : (
                <>
                  <span style={LS.kakaoBtnIcon}>
                    <svg width="18" height="18" viewBox="0 0 24 24" fill="black">
                      <path d="M12 3C6.477 3 2 6.477 2 10.667c0 2.67 1.577 5.022 3.957 6.445L4.9 20.7a.5.5 0 00.73.553L9.5 18.96A11.56 11.56 0 0012 19.333C17.523 19.333 22 15.857 22 11.667S17.523 3 12 3z"/>
                    </svg>
                  </span>
                  카카오로 시작하기
                </>
              )}
            </button>
            {err && <div style={LS.err}>{err}</div>}
            <div style={LS.divider}><span>또는</span></div>
            <button onClick={()=>setStep("phone")} style={LS.phoneBtn}>📱 전화번호로 로그인</button>
          </div>
        )}
        {step === "phone" && (
          <div style={LS.form}>
            <div style={LS.stepTitle}>전화번호 입력</div>
            <input style={LS.inp} placeholder="010-0000-0000" value={phone}
              onChange={e=>{ setPhone(e.target.value); setErr(""); }}
              onKeyDown={e=>e.key==="Enter"&&sendCode()} autoFocus />
            {err && <div style={LS.err}>{err}</div>}
            <button onClick={sendCode} disabled={loading} style={LS.submitBtn}>
              {loading ? "발송 중..." : "인증번호 발송"}
            </button>
            <button onClick={()=>{setStep("main");setErr("");}} style={LS.backBtn}>← 돌아가기</button>
          </div>
        )}
        {step === "code" && (
          <div style={LS.form}>
            <div style={LS.stepTitle}>인증번호 입력</div>
            <div style={{fontSize:12,color:"#6b7280",marginBottom:10,textAlign:"center"}}>{phone}으로 발송된 4자리를 입력하세요<br/><span style={{color:"#d97706"}}>(데모: 1234)</span></div>
            <input style={{...LS.inp,textAlign:"center",fontSize:24,letterSpacing:12,fontWeight:700}} placeholder="0000"
              maxLength={4} value={code} onChange={e=>{ setCode(e.target.value); setErr(""); }}
              onKeyDown={e=>e.key==="Enter"&&verify()} autoFocus />
            {err && <div style={LS.err}>{err}</div>}
            <button onClick={verify} disabled={loading} style={LS.submitBtn}>
              {loading ? "확인 중..." : "확인"}
            </button>
            <button onClick={()=>{setStep("phone");setCode("");setErr("");}} style={LS.backBtn}>← 다시 발송</button>
          </div>
        )}
      </div>
    </div>
  );
}
const LS = {
  bg:       { display:"flex",alignItems:"center",justifyContent:"center",minHeight:"100vh",background:"#f3f4f6" },
  card:     { background:"#ffffff",border:"1px solid #e5e7eb",borderRadius:20,padding:"40px 36px",width:"min(380px,90vw)",boxShadow:"0 25px 50px rgba(15,23,42,0.10)" },
  logoArea: { textAlign:"center",marginBottom:32 },
  logoIcon: { fontSize:52,marginBottom:10 },
  logoText: { fontSize:18,fontWeight:700,color:"#111827",letterSpacing:"-0.5px" },
  logoSub:  { fontSize:11,color:"#6b7280",marginTop:5,lineHeight:1.5 },
  form:     { display:"flex",flexDirection:"column",gap:10 },
  kakaoBtn: { display:"flex",alignItems:"center",justifyContent:"center",gap:8,background:"#FEE500",color:"#000",border:"none",borderRadius:10,padding:"13px",fontWeight:700,fontSize:14,cursor:"pointer",boxShadow:"0 2px 8px rgba(15,23,42,0.10)" },
  kakaoBtnIcon:{ display:"flex",alignItems:"center" },
  phoneBtn: { background:"#ffffff",color:"#1f2937",border:"1px solid #d9dde3",borderRadius:10,padding:"13px",fontWeight:500,fontSize:14,cursor:"pointer" },
  divider:  { display:"flex",alignItems:"center",gap:10,color:"#d9dde3",fontSize:12 },
  stepTitle:{ fontSize:15,fontWeight:600,color:"#111827",textAlign:"center",marginBottom:4 },
  inp:      { background:"#ffffff",border:"1px solid #d9dde3",borderRadius:8,padding:"12px 14px",color:"#111827",fontSize:15,outline:"none",width:"100%",boxSizing:"border-box" },
  submitBtn:{ background:"#3b82f6",color:"white",border:"none",borderRadius:8,padding:"13px",fontWeight:600,fontSize:14,cursor:"pointer" },
  backBtn:  { background:"none",color:"#6b7280",border:"none",padding:"8px",cursor:"pointer",fontSize:13,width:"100%",textAlign:"center" },
  err:      { color:"#dc2626",fontSize:12,textAlign:"center" },
  notice:   { fontSize:10,color:"#d9dde3",textAlign:"center",lineHeight:1.6,marginTop:8 },
};

/* ═══════════════════════════════════════════════════════
   MAIN APP — SHELL (모바일 대응)
═══════════════════════════════════════════════════════ */
function MainApp({ user, onLogout }) {
  const [page, setPage]       = useState(() => {
    const hash = window.location.hash.replace("#","");
    return NAV_ITEMS.find(n=>n.id===hash) ? hash : "grouporders";
  });
  const [sideOpen, setSide]   = useState(true);
  const [drawerOpen, setDrw]  = useState(false);
  const [toast, setToast]     = useState(null);
  const [botOpen, setBotOpen] = useState(false);
  const isMobile              = useIsMobile();

  // 페이지 변경 시 URL 해시 업데이트
  useEffect(() => { window.location.hash = page; }, [page]);

  // ── GLOBAL DATA STATE ──
  const [uniforms,  setU]  = useState([]);
  const [equips,    setE]  = useState([]);
  const [invHist,   setIH] = useState([]);
  const [agencies,  setAg] = useState([]);
  const [uSales,    setUS] = useState([]);
  const [eSales,    setES] = useState([]);
  const [orders,    setOr] = useState([]);
  const [customers, setC]  = useState([]);
  const [payments,  setP]  = useState([]);
  const [invoices,  setIn] = useState([]);
  const [templates, setT]  = useState(DEFAULT_TPLS);
  const [groupOrders, setGO] = useState([]);
  const [dbReady,   setDbR]= useState(false);

  useEffect(() => {
    (async () => {
      const [u,e,ih,ag,us,es,or,c,p,inv,t,go] = await Promise.all([
        ld("inv:uniforms",[]).then(a=>unpackImgs(a,"imgSrc")), ld("inv:equips",[]), ld("inv:history",[]), ld("inv:agencies",[]),
        ld("sales:uniform",[]), ld("sales:equip",[]),
        ld("orders:list",[]),
        ld("crm:customers",[]), ld("crm:payments",[]), ld("crm:invoices",[]), ld("crm:templates",DEFAULT_TPLS),
        ld("go:list",[]),
      ]);
      setU(u);setE(e);setIH(ih);setAg(ag);setUS(us);setES(es);setOr(or);setC(c);setP(p);setIn(inv);setT(t);setGO(go);
      setDbR(true);
    })();
  }, []);

  const toast_ = (msg,ok=true) => { setToast({msg,ok}); setTimeout(()=>setToast(null),2800); };

  const su  = async n => { setU(n);  await sv("inv:uniforms", await packImgs(n,"imgSrc","inv:uimg",x=>x.id||x.name)); };
  const se  = async n => { setE(n);  await sv("inv:equips",n); };
  const sih = async n => { setIH(n); await sv("inv:history",n); };
  const sag = async n => { setAg(n); await sv("inv:agencies",n); };
  const sus = async n => { setUS(n); await sv("sales:uniform",n); };
  const ses = async n => { setES(n); await sv("sales:equip",n); };
  const sor = async n => { setOr(n); await sv("orders:list",n); };
  const sc  = async n => { setC(n);  await sv("crm:customers",n); };
  const sp  = async n => { setP(n);  await sv("crm:payments",n); };
  const si  = async n => { setIn(n); await sv("crm:invoices",n); };
  const st  = async n => { setT(n);  await sv("crm:templates",n); };
  const sgo = async n => { setGO(n); await sv("go:list",n); };

  const unpaidCount = payments.filter(p=>!p.paid).length;
  const db = { uniforms,equips,invHist,agencies,uSales,eSales,orders,customers,payments,invoices,templates,groupOrders,
    su,se,sih,sag,sus,ses,sor,sc,sp,si,st,sgo,toast_ };

  const goPage = (id) => { setPage(id); setDrw(false); };

  if (!dbReady) return <Loading />;

  // ── BOTTOM NAV items (모바일: 자주쓰는 5개 + 더보기) ──
  const BOT_NAV = [
    { id:"grouporders", icon:"🚚", label:"주문현황" },
    { id:"calendar",    icon:"📅", label:"캘린더" },
    { id:"payments",    icon:"💳", label:"입금확인" },
    { id:"sales",       icon:"📊", label:"매출" },
    { id:"__more__",    icon:"☰",  label:"더보기" },
  ];

  const curItem = NAV_ITEMS.find(n=>n.id===page);

  return (
    <div style={{ display:"flex", height:"100vh", background:"#f3f4f6", color:"#1f2937",
      fontFamily:"'Pretendard','Malgun Gothic','Apple SD Gothic Neo',sans-serif",
      overflow:"hidden", flexDirection: isMobile ? "column" : "row" }}>

      {/* ── PC SIDEBAR ── */}
      {!isMobile && (
        <div style={{ width:sideOpen?220:56, background:"#ffffff", borderRight:"1px solid #e5e7eb",
          display:"flex", flexDirection:"column", transition:"width 0.2s", flexShrink:0, overflow:"hidden" }}>
          <div style={{ padding:"14px 12px", borderBottom:"1px solid #e5e7eb" }}>
            <div style={{ display:"flex", alignItems:"center", justifyContent:"space-between", marginBottom:sideOpen?10:0 }}>
              {sideOpen && <span style={{ fontSize:13, fontWeight:700, color:"#111827", whiteSpace:"nowrap" }}>🏓 티밸런스</span>}
              <button style={{ background:"none", border:"none", color:"#6b7280", cursor:"pointer", fontSize:12, padding:4, borderRadius:4 }}
                onClick={()=>setSide(p=>!p)}>{sideOpen?"◀":"▶"}</button>
            </div>
            {sideOpen && <div style={{ display:"flex", alignItems:"center", gap:8, padding:"6px 0" }}>
              {user.avatar ? <img src={user.avatar} alt="" style={{width:22,height:22,borderRadius:"50%",objectFit:"cover",verticalAlign:"middle"}} /> : <span style={{fontSize:18}}>👤</span>}
              <div>
                <div style={{ fontSize:12, fontWeight:600, color:"#111827" }}>{user.name}</div>
            {user.email&&<div style={{fontSize:10,color:"#6b7280"}}>{user.email}</div>}
                <div style={{ fontSize:10, color:"#6b7280" }}>{user.phone||"카카오 로그인"}</div>
              </div>
            </div>}
          </div>
          <nav style={{ flex:1, padding:"8px 6px", overflowY:"auto", display:"flex", flexDirection:"column", gap:2 }}>
            {NAV_ITEMS.map(item=>(
              <div key={item.id} style={{ display:"flex", alignItems:"center", gap:10, padding:"9px 10px", borderRadius:8,
                cursor:"pointer", transition:"all 0.15s",
                background:page===item.id?"#ffffff":"transparent",
                color:page===item.id?"#111827":"#6b7280",
                borderLeft:page===item.id?"3px solid #3b82f6":"3px solid transparent" }}
                onClick={()=>setPage(item.id)} title={item.label}>
                <span style={{ fontSize:16, flexShrink:0, width:20, textAlign:"center" }}>{item.icon}</span>
                {sideOpen && <span style={{ fontSize:12, fontWeight:500, whiteSpace:"nowrap", display:"flex", alignItems:"center", gap:6 }}>
                  {item.label}
                  {item.id==="payments"&&unpaidCount>0&&<span style={{ background:"#ef4444", color:"white", borderRadius:10, padding:"1px 5px", fontSize:10, fontWeight:700 }}>{unpaidCount}</span>}
                </span>}
              </div>
            ))}
          </nav>
          {sideOpen && <div style={{ padding:"12px", borderTop:"1px solid #e5e7eb" }}>
            <button style={{ background:"none", border:"1px solid #d9dde3", color:"#6b7280", borderRadius:7, padding:"7px 12px", cursor:"pointer", fontSize:12, width:"100%" }}
              onClick={onLogout}>🚪 로그아웃</button>
          </div>}
        </div>
      )}

      {/* ── MOBILE DRAWER OVERLAY ── */}
      {isMobile && drawerOpen && (
        <div style={{ position:"fixed", inset:0, zIndex:300, display:"flex" }}>
          {/* backdrop */}
          <div style={{ position:"absolute", inset:0, background:"rgba(0,0,0,0.7)" }} onClick={()=>setDrw(false)}/>
          {/* drawer panel */}
          <div style={{ position:"relative", width:260, background:"#ffffff", borderRight:"1px solid #e5e7eb",
            display:"flex", flexDirection:"column", height:"100%", zIndex:1 }}>
            <div style={{ padding:"16px 14px", borderBottom:"1px solid #e5e7eb", display:"flex", alignItems:"center", justifyContent:"space-between" }}>
              <div style={{ display:"flex", alignItems:"center", gap:10 }}>
                {user.avatar ? <img src={user.avatar} alt="" style={{width:28,height:28,borderRadius:"50%",objectFit:"cover"}} /> : <span style={{fontSize:22}}>👤</span>}
                <div>
                  <div style={{ fontSize:13, fontWeight:700, color:"#111827" }}>{user.name}</div>
              {user.email&&<div style={{fontSize:10,color:"#6b7280"}}>{user.email}</div>}
                  <div style={{ fontSize:11, color:"#6b7280" }}>{user.phone||"카카오 로그인"}</div>
                </div>
              </div>
              <button style={{ background:"none", border:"none", color:"#6b7280", fontSize:20, cursor:"pointer" }} onClick={()=>setDrw(false)}>✕</button>
            </div>
            <nav style={{ flex:1, padding:"10px 8px", overflowY:"auto", display:"flex", flexDirection:"column", gap:2 }}>
              {NAV_ITEMS.map(item=>(
                <div key={item.id} style={{ display:"flex", alignItems:"center", gap:12, padding:"12px 12px", borderRadius:10,
                  cursor:"pointer",
                  background:page===item.id?"#ffffff":"transparent",
                  color:page===item.id?"#111827":"#4b5563",
                  borderLeft:page===item.id?"3px solid #3b82f6":"3px solid transparent" }}
                  onClick={()=>goPage(item.id)}>
                  <span style={{ fontSize:18 }}>{item.icon}</span>
                  <span style={{ fontSize:14, fontWeight:page===item.id?600:400 }}>
                    {item.label}
                    {item.id==="payments"&&unpaidCount>0&&<span style={{ background:"#ef4444", color:"white", borderRadius:10, padding:"1px 6px", fontSize:11, fontWeight:700, marginLeft:6 }}>{unpaidCount}</span>}
                  </span>
                </div>
              ))}
            </nav>
            <div style={{ padding:"14px", borderTop:"1px solid #e5e7eb" }}>
              <button style={{ background:"#ffffff", border:"1px solid #d9dde3", color:"#4b5563", borderRadius:8, padding:"10px", cursor:"pointer", fontSize:13, width:"100%" }}
                onClick={()=>{ onLogout(); setDrw(false); }}>🚪 로그아웃</button>
            </div>
          </div>
        </div>
      )}

      {/* ── MAIN CONTENT ── */}
      <div style={{ flex:1, display:"flex", flexDirection:"column", overflow:"hidden", minWidth:0 }}>
        {/* TOP BAR */}
        <div style={{ display:"flex", alignItems:"center", justifyContent:"space-between",
          padding: isMobile ? "10px 14px" : "12px 20px",
          background:"#ffffff", borderBottom:"1px solid #e5e7eb", flexShrink:0 }}>
          <div style={{ display:"flex", alignItems:"center", gap:10 }}>
            {isMobile && (
              <button style={{ background:"none", border:"none", color:"#4b5563", fontSize:20, cursor:"pointer", padding:"2px 4px", lineHeight:1 }}
                onClick={()=>setDrw(true)}>☰</button>
            )}
            <div style={{ fontSize: isMobile?14:16, fontWeight:600, color:"#111827" }}>
              {curItem?.icon} {curItem?.label}
            </div>
          </div>
          <div style={{ display:"flex", alignItems:"center", gap:10 }}>
            {/* 알림 벨 */}
            <NotifBell payments={payments} groupOrders={groupOrders} onGoPage={goPage}/>
            <div style={{ fontSize:11, color:"#6b7280" }}>
              {new Date().toLocaleDateString("ko-KR",{month:"short",day:"numeric",weekday:"short"})}
            </div>
          </div>
        </div>

        {/* PAGE CONTENT */}
        {/* DesignTool: 탭 이탈 시에도 상태 유지를 위해 항상 마운트, display:none으로 숨김 */}
        <div style={{ flex:1, overflowY:"auto", padding: isMobile ? 12 : 20,
          paddingBottom: isMobile ? 80 : 20, display: page==="design" ? "block" : "none" }}>
          <DesignTool isMobile={isMobile} db={db}/>
        </div>
        <div style={{ flex:1, overflowY:"auto", padding: isMobile ? 12 : 20,
          paddingBottom: isMobile ? 80 : 20, display: page!=="design" ? "block" : "none" }}>
          {page==="grouporders"&& <GroupOrdersPage db={db} isMobile={isMobile}/>}
          {page==="calendar"   && <CalendarPage db={db} isMobile={isMobile}/>}
          {page==="inventory" && <InventoryPage db={db} isMobile={isMobile}/>}
          {page==="sales"     && <SalesPage db={db} isMobile={isMobile}/>}
          {page==="orders"    && <OrdersPage db={db} isMobile={isMobile}/>}
          {page==="crm"       && <CRMPage db={db} isMobile={isMobile}/>}
          {page==="payments"  && <PaymentsPage db={db} isMobile={isMobile}/>}
          {page==="invoices"  && <InvoicesPage db={db} isMobile={isMobile}/>}
          {page==="messages"  && <MessagesPage db={db} isMobile={isMobile}/>}
        </div>
      </div>

      {/* ── MOBILE BOTTOM NAV ── */}
      {isMobile && (
        <div style={{ position:"fixed", bottom:0, left:0, right:0, zIndex:200,
          background:"#ffffff", borderTop:"1px solid #e5e7eb",
          display:"flex", alignItems:"stretch",
          paddingBottom:"env(safe-area-inset-bottom,0px)" }}>
          {BOT_NAV.map(item=>{
            const isActive = item.id==="__more__" ? false : page===item.id;
            const isMore   = item.id==="__more__";
            return (
              <div key={item.id} style={{ flex:1, display:"flex", flexDirection:"column", alignItems:"center",
                justifyContent:"center", padding:"8px 4px 6px",
                cursor:"pointer", position:"relative",
                color: isActive?"#3b82f6":"#6b7280",
                borderTop: isActive?"2px solid #3b82f6":"2px solid transparent" }}
                onClick={()=>isMore ? setDrw(true) : goPage(item.id)}>
                <span style={{ fontSize:18, lineHeight:1 }}>{item.icon}</span>
                <span style={{ fontSize:10, marginTop:3, fontWeight:isActive?600:400 }}>{item.label}</span>
                {item.id==="payments" && unpaidCount>0 && (
                  <span style={{ position:"absolute", top:4, right:"calc(50% - 18px)",
                    background:"#ef4444", color:"white", borderRadius:10,
                    padding:"0px 4px", fontSize:9, fontWeight:700, minWidth:14, textAlign:"center" }}>{unpaidCount}</span>
                )}
              </div>
            );
          })}
        </div>
      )}

      {toast && <div style={{ position:"fixed", bottom: isMobile?76:24, left:"50%", transform:"translateX(-50%)",
        padding:"10px 26px", borderRadius:10, color:"white", fontSize:13, fontWeight:500,
        zIndex:999, boxShadow:"0 4px 24px rgba(15,23,42,0.10)", whiteSpace:"nowrap",
        background:toast.ok?"#d1fae5":"#fee2e2" }}>{toast.msg}</div>}

      {/* ── 티봇 AI 챗봇 ── */}
      <TiBotFloat open={botOpen} onToggle={()=>setBotOpen(p=>!p)} isMobile={isMobile}/>
    </div>
  );
}
const A = {
  root:        { display:"flex",height:"100vh",background:"#f3f4f6",color:"#1f2937",fontFamily:"'Pretendard','Malgun Gothic','Apple SD Gothic Neo',sans-serif",overflow:"hidden" },
  sidebar:     { width:220,background:"#ffffff",borderRight:"1px solid #e5e7eb",display:"flex",flexDirection:"column",transition:"width 0.2s",flexShrink:0,overflow:"hidden" },
  sidebarClosed:{ width:56 },
  sideTop:     { padding:"14px 12px",borderBottom:"1px solid #e5e7eb" },
  sideLogoRow: { display:"flex",alignItems:"center",justifyContent:"space-between",marginBottom:10 },
  sideLogo:    { fontSize:13,fontWeight:700,color:"#111827",whiteSpace:"nowrap" },
  sideToggle:  { background:"none",border:"none",color:"#6b7280",cursor:"pointer",fontSize:12,padding:4,borderRadius:4,flexShrink:0 },
  sideUser:    { display:"flex",alignItems:"center",gap:8,padding:"6px 0" },
  nav:         { flex:1,padding:"8px 6px",overflowY:"auto",display:"flex",flexDirection:"column",gap:2 },
  navItem:     { display:"flex",alignItems:"center",gap:10,padding:"9px 10px",borderRadius:8,cursor:"pointer",transition:"all 0.15s",color:"#6b7280" },
  navItemA:    { background:"#eff4ff",color:"#1d4ed8",fontWeight:600,borderLeft:"3px solid #2563eb" },
  navIcon:     { fontSize:16,flexShrink:0,width:20,textAlign:"center" },
  navLabel:    { fontSize:12,fontWeight:500,whiteSpace:"nowrap",display:"flex",alignItems:"center",gap:6 },
  navBadge:    { background:"#ef4444",color:"white",borderRadius:10,padding:"1px 5px",fontSize:10,fontWeight:700 },
  sideBottom:  { padding:"12px",borderTop:"1px solid #e5e7eb" },
  logoutBtn:   { background:"none",border:"1px solid #d9dde3",color:"#6b7280",borderRadius:7,padding:"7px 12px",cursor:"pointer",fontSize:12,width:"100%",transition:"all 0.15s" },
  main:        { flex:1,display:"flex",flexDirection:"column",overflow:"hidden" },
  topBar:      { display:"flex",alignItems:"center",justifyContent:"space-between",padding:"12px 20px",background:"#ffffff",borderBottom:"1px solid #e5e7eb",flexShrink:0 },
  pageTitle:   { fontSize:16,fontWeight:600,color:"#111827" },
  pageContent: { flex:1,overflowY:"auto",padding:20 },
  toast:       { position:"fixed",bottom:24,left:"50%",transform:"translateX(-50%)",padding:"10px 26px",borderRadius:10,color:"#111827",border:"1px solid #d9dde3",fontSize:13,fontWeight:500,zIndex:999,boxShadow:"0 4px 24px rgba(15,23,42,0.10)",whiteSpace:"nowrap" },
};

/* ═══════════════════════════════════════════════════════
   MODULE 1 — DESIGN TOOL
═══════════════════════════════════════════════════════ */
const PW=720, PH=450;
let _lid=0; const nid=()=>`L${++_lid}_${Date.now()}`;
const _mctx = document.createElement("canvas").getContext("2d");
// ponytail: 글꼴이 아직 안 불러와졌으면 폭이 조금 틀림 — 글꼴 로딩이 끝나면 다시 그려서 맞춤
const textW = l => { _mctx.font=`${l.italic?"italic ":""}${l.fontWeight||"bold"} ${l.fontSize}px ${l.fontFamily}`; _mctx.letterSpacing=(l.letterSpacing||0)+"px"; return _mctx.measureText(l.text).width; };
const fitScale = l => { const sx=l.scaleX||1; if(!l.fitW) return sx; const w=textW(l); return w*sx>l.fitW ? l.fitW/w : sx; };
const ROMAN_SUR = {김:"KIM",이:"LEE",박:"PARK",최:"CHOI",정:"JUNG",강:"KANG",조:"CHO",윤:"YOON",장:"JANG",임:"LIM",한:"HAN",오:"OH",서:"SEO",신:"SHIN",권:"KWON",황:"HWANG",안:"AHN",송:"SONG",류:"RYU",유:"YOO",전:"JEON",홍:"HONG",고:"KO",문:"MOON",양:"YANG",손:"SON",배:"BAE",백:"BAEK",허:"HEO",남:"NAM",심:"SHIM",노:"NOH",하:"HA",곽:"KWAK",성:"SUNG",차:"CHA",주:"JOO",우:"WOO",구:"KOO",민:"MIN",진:"JIN",지:"JI",엄:"EOM",채:"CHAE",원:"WON",천:"CHEON",방:"BANG",공:"KONG",현:"HYUN",함:"HAM",변:"BYUN",염:"YEOM",여:"YEO",추:"CHOO",도:"DO",소:"SO",석:"SEOK",선:"SUN",설:"SEOL",마:"MA",길:"GIL",연:"YEON",위:"WI",표:"PYO",명:"MYUNG",기:"KI",반:"BAN",라:"RA",왕:"WANG",금:"KEUM",옥:"OK",육:"YOOK",인:"IN",맹:"MAENG",제:"JE",모:"MO",탁:"TAK",국:"KOOK",어:"EO",은:"EUN",편:"PYUN",용:"YONG"};
const R_CHO=["G","KK","N","D","TT","R","M","B","PP","S","SS","","J","JJ","CH","K","T","P","H"];
const R_JUNG=["A","AE","YA","YAE","EO","E","YEO","YE","O","WA","WAE","OE","YO","U","WO","WE","WI","YU","EU","UI","I"];
const R_JONG=["","K","K","K","N","N","N","T","L","K","M","L","L","L","P","L","M","P","P","T","T","NG","T","T","K","T","P","T"];
// ponytail: 두 글자 성(남궁·황보 등)은 한 글자씩 옮김 — 필요해지면 성 목록에 추가
const romanize = t => [...t.trim()].map((ch,i)=>{ const c=ch.charCodeAt(0)-0xAC00; if(c<0||c>11171) return ch.trim(); if(i===0&&ROMAN_SUR[ch]) return ROMAN_SUR[ch]; return R_CHO[Math.floor(c/588)]+R_JUNG[Math.floor(c%588/28)]+R_JONG[c%28]; }).filter(Boolean).join(" ");
console.assert(romanize("김재원")==="KIM JAE WON" && romanize("최유영")==="CHOI YU YEONG", "romanize");
const STYLE_KEYS=["fontFamily","fontWeight","fontSize","color","strokeColor","strokeWidth","italic","letterSpacing","scaleX","fitW"];
const COLORS=["#ffffff","#000000","#ffdd00","#ff3333","#3399ff","#00cc66","#ff6600","#cc33ff","#ff99cc","#99ccff"];

function DesignTool({db}) {
  const [mockup, setMockup]   = useState(null);
  const [mockupLib, setLib]   = useState([]);    // {name,src}[] 등록된 목업 라이브러리
  const [selLib, setSelLib]   = useState("");    // 드롭다운 선택값
  const [libDrag, setLibDrag] = useState(false); // 라이브러리 드래그오버
  const [upProg, setUpProg]   = useState(null);  // {current,total,name} 업로드 진행상태
  const [fontProg, setFontProg] = useState(null); // {current,total,name,pct} 폰트 업로드 진행
  const [layers, setLayers]   = useState([]);
  const [sel, setSel]         = useState(null);      // 속성 탭 표시용 (마지막 선택)
  const [selIds, setSelIds]   = useState(new Set()); // 멀티셀렉트용 Set
  const selIdsRef             = useRef(new Set());   // 동기 ref (onMM 콜백용)
  const [guides, setGuides]   = useState({v:null,h:null});
  const [marq, setMarqS]      = useState(null);
  const marqRef = useRef(null), skipClick = useRef(false), topsRef = useRef({});
  const setMarq = m => { marqRef.current=m; setMarqS(m); };
  // 여러 개 고른 묶음의 테두리(시안 좌표). 위·아래 가운데 점으로 묶음을 통째로 키우거나 줄임
  const [gbox, setGbox] = useState(null);
  useEffect(()=>{
    const st=prevRef.current; if(selIds.size<2||!st){ setGbox(null); return; }
    const R=st.getBoundingClientRect(), k=R.width/st.offsetWidth; let l=1e9,t=1e9,r=-1e9,b=-1e9;
    st.querySelectorAll("[data-lid]").forEach(el=>{ if(!selIds.has(el.dataset.lid)) return; const q=el.getBoundingClientRect();
      l=Math.min(l,(q.left-R.left)/k-st.clientLeft); t=Math.min(t,(q.top-R.top)/k-st.clientTop); r=Math.max(r,(q.right-R.left)/k-st.clientLeft); b=Math.max(b,(q.bottom-R.top)/k-st.clientTop); });
    setGbox(r>l?{x:l,y:t,w:r-l,h:b-t}:null);
  },[layers,selIds]);
  const startGroupScale = (e,edge) => {
    e.stopPropagation(); e.preventDefault();
    const rect=prevRef.current.getBoundingClientRect(), k=rect.width/prevRef.current.offsetWidth;
    historyRef.current=[...historyRef.current.slice(-(MAX_HISTORY-1)),[...layers]];
    dragRef.current={ mode:"gscale",edge,sx:(e.clientX-rect.left)/k,sy:(e.clientY-rect.top)/k,box:gbox,orig:Object.fromEntries(layers.filter(l=>selIds.has(l.id)).map(l=>[l.id,l])) };
  };
  const [moving, setMoving]   = useState(false);
  const [editTxt, setEditTxt] = useState(null);
  const [zoom, setZoom]       = useState(1);
  const centerRef             = useRef(null);
  const [reading, setReading] = useState(false);
  const [back, setBack]       = useState({x:553,y:90,dark:true});
  const backRef               = useRef(back);
  const switchRef             = useRef(false);
  const [styles, setStyles]   = useState([]);
  const [logos, setLogos]     = useState([]);
  const [logoImgs, setLogoImgs] = useState({});
  const [allLogos, setAllLogos] = useState(false);
  const [hist, setHist]       = useState(null);      // 작업 내역 창 {q,n}
  const [thumbs, setThumbs]   = useState({});
  const mkCache               = useRef(new Map());
  const thumbBusy             = useRef(new Set());
  const [, setFontTick]       = useState(0);
  useEffect(()=>{
    ld("ds:__backTops",{}).then(t=>{ topsRef.current=t; });
    ld("ds:__styles",[]).then(setStyles); ld("ds:__logos",[]).then(setLogos);
    const f=()=>setFontTick(t=>t+1); document.fonts.addEventListener("loadingdone",f);
    return ()=>document.fonts.removeEventListener("loadingdone",f);
  },[]);
  const clipRef               = useRef([]);
  const actRef                = useRef({});
  useEffect(()=>{
    const ro = new ResizeObserver(([e])=>{ if(e.contentRect.width>0) setZoom(Math.min(1,(e.contentRect.width-4)/PW)); });
    ro.observe(centerRef.current);
    return ()=>ro.disconnect();
  },[]);
  const historyRef            = useRef([]);           // Undo 스택
  const MAX_HISTORY           = 50;
  const [fonts, setFonts]       = useState(BUILTIN_FONTS);
  const fontLoadedRef           = useRef(false); // 폰트 초기 로드 여부
  const [custName, setCN]     = useState("");
  const [saves, setSaves]     = useState([]);
  const [saveQ, setSaveQ]     = useState("");
  const [clubQ, setClubQ]     = useState("");
  const [roster, setRoster]   = useState(null);
  const [vers, setVers]       = useState(null);      // 수정 기록 창 [{slot,savedAt,layerCount}]
  const [memo, setMemo]       = useState("");
  const [fo, setFo]           = useState(null);      // 공장 주문서 창 {text,rows,skipped,code,due,urgent,note1,note2}
  const [openClub, setOpenClub] = useState(""); // [{key,custName,savedAt,layerCount}]
  const [rTab, setRTab]       = useState("props");
  const [toast_, setToast]    = useState(null);
  const [drag, setDrag]       = useState(false);
  const dragRef = useRef(null);
  const prevRef = useRef(null);
  const mkRef=useRef(), lgRef=useRef(), fnRef=useRef(), libRef=useRef();
  const upd = (id,p) => setLayers(l=>l.map(x=>x.id===id?{...x,...p}:x));
  const selL = layers.find(l=>l.id===sel)||null;
  const toast = (m,ok=true) => { setToast({m,ok}); setTimeout(()=>setToast(null),2200); };

  // ── 초기 로드
  const libLoadedRef  = useRef(false); // 초기 로드 여부 추적
  const draftLoadedRef = useRef(false); // 드래프트 로드 완료 여부
  useEffect(()=>{ (async()=>{
    // 거래처 저장 목록 로드 (Firestore)
    try{ const raw=await ld("ds:__saves",[]); const list=raw.map(x=>typeof x==="string"?{key:x,custName:x,savedAt:null,layerCount:0}:x); setSaves(list); }catch{}
    // 목업 이미지 라이브러리 로드 (Firestore: URL 목록)
    try{
      const lib=await ld("ds:__mklib",[]);
      if(lib?.length) setLib(await unpackImgs(lib,"url"));
    }catch(e){ console.error("라이브러리 로드 실패",e); }
    finally{ libLoadedRef.current=true; }
    // ── 커스텀 폰트 복원
    // 전략: IndexedDB(같은기기 캐시) → Firebase URL 직접 로드(다른기기)
    // fetch()는 Firebase Storage에서 CORS 차단되므로 URL 방식 FontFace 사용
    try{
      const saved = await ld("ds:__fonts",[]);
      if(saved?.length){
        const out=[];
        for(const f0 of saved){
          let f=f0;
          try{
            // 1) 이 기기 캐시(IndexedDB)
            let buf = await idbGet("font:"+f.name).catch(()=>null);
            // 이 기기에만 있던 폰트 → 서버에 올려 다른 컴퓨터에서도 쓰게 함
            if(buf && !f.chunks){
              try{ f={...f, chunks: await fileSave("ds:fontfile:"+f.name, buf)}; }catch(_){}
            }
            // 2) 다른 기기: 서버(Firestore)에서 받아 캐시
            if(!buf && f.chunks){
              buf = await fileLoad("ds:fontfile:"+f.name, f.chunks);
              if(buf) idbSet("font:"+f.name, buf).catch(()=>{});
            }
            if(buf){
              const ff = new FontFace(f.name, buf, {weight:f.weight||"400"});
              await ff.load(); document.fonts.add(ff);
            } else if(f.url){
              const ff = new FontFace(f.name, `url(${f.url})`, {weight:f.weight||"400"});
              await ff.load(); document.fonts.add(ff);
            } else console.warn("폰트 파일을 찾을 수 없음:", f.name);
          }catch(e){ console.warn("폰트 복원 실패:",f.name,e); }
          out.push(f); // 불러오기에 실패해도 목록에서는 지우지 않음 (직접 삭제할 때만 지움)
        }
        setFonts(p=>{
          const bn=new Set(BUILTIN_FONTS.map(f=>f.name)), names=new Set(out.map(f=>f.name));
          return [...BUILTIN_FONTS, ...out, ...p.filter(f=>!bn.has(f.name)&&!names.has(f.name))];
        });
      }
    }catch(e){ console.error("폰트 목록 로드 실패",e); }
    finally{ fontLoadedRef.current=true; }
    // ── 드래프트 복원: 새로고침/탭이동 후 마지막 작업 상태 복원
    try{
      const draft = (await idbGet("draft").catch(()=>null)) || await ld("ds:__draft", null);
      if(draft?.layers?.length || draft?.mockup){
        if(draft.mockup) setMockup(draft.mockup);
        if(draft.layers?.length) setLayers(draft.layers);
        if(draft.custName) setCN(draft.custName);
        if(draft.memo) setMemo(draft.memo);
      }
    }catch(e){ console.warn("드래프트 복원 실패",e); }
    finally{ draftLoadedRef.current = true; }
  })(); },[]);

  // ── mockupLib 변경될 때마다 Firestore에 자동 저장
  useEffect(()=>{
    if(!libLoadedRef.current) return;
    // 서버 주소(https)는 그대로, data URL은 이미지별 문서로 분리 저장
    packImgs(mockupLib.filter(x=>x.url),"url","ds:mkimg",x=>x.name).then(l=>sv("ds:__mklib", l));
  },[mockupLib]);

  // ── 드래프트 자동저장: mockup/layers/custName 변경 시 Firestore에 실시간 저장
  //    새로고침/탭이동 후에도 마지막 작업 상태 유지
  const draftTimerRef = useRef(null);
  useEffect(()=>{
    if(!draftLoadedRef.current) return; // 드래프트 로드 전 저장 방지
    clearTimeout(draftTimerRef.current);
    draftTimerRef.current = setTimeout(()=>{
      idbSet("draft", {mockup, layers, custName, memo, updatedAt: new Date().toISOString()})
        .catch(e=>notifyFail("작업 중인 시안 자동저장 실패: "+(e?.message||e)));
    }, 800); // 800ms 디바운스
    return ()=>clearTimeout(draftTimerRef.current);
  },[mockup, layers, custName, memo]);

  // ── selIds → selIdsRef 동기화
  useEffect(()=>{ selIdsRef.current = selIds; },[selIds]);

  // ── fonts 변경될 때마다 Firestore에 자동 저장 (BUILTIN 제외)
  useEffect(()=>{
    if(!fontLoadedRef.current) return;
    const builtinNames = new Set(BUILTIN_FONTS.map(f=>f.name));
    // url 없는 폰트도 name 기록 (Firebase 업로드 실패해도 목록 유지)
    const toSave = fonts.filter(f=>!builtinNames.has(f.name));
    sv("ds:__fonts", toSave).catch(console.error);
  },[fonts]);

  // 일러스트·포토샵에서 그림으로 넘어온 이름을 같은 자리의 글자로 바꿈. 글꼴은 원본과 다를 수 있어서 바꾼 뒤 직접 고름
  const imgToText = async l => {
    const text=window.prompt("이 그림 자리에 넣을 글자를 적어 주세요 (예: 공 혜 정)");
    if(!text?.trim()) return;
    const f=fonts[fonts.length-1], h=Math.min(l.height,44);
    const [t]=await fitBoxLayers([{ id:nid(),type:"text",text:text.trim(),fontFamily:f?.value||f?.name||"'Arial Black',sans-serif",fontWeight:f?.weight||"900",color:recColors[0],strokeColor:"#000000",strokeWidth:0,italic:false,letterSpacing:0,textAlign:"center",
      box:{x:l.x,y:l.y+(l.height-h)/2,w:l.width,h} }]);
    pushHist(); setLayers(ls=>ls.map(x=>x.id===l.id?t:x)); setSel(t.id); pickIds(new Set([t.id]));
  };
  // 그림 조각 전부를 Claude 가 읽어서, 평범한 한 줄 글자인 것만 같은 자리의 글자로 바꿈. 로고는 그대로 둠
  const imgsToText = async () => {
    const logos=layers.filter(l=>l.type==="logo"&&l.src);
    if(!logos.length){ toast("글자로 바꿀 그림이 없어요",false); return; }
    if(!getKey()){ toast("공장 주문서 → ⚙ API 키 설정에서 키를 먼저 넣어 주세요",false); return; }
    setReading(true);
    try{
      // 흰 글자·검은 글자 모두 보이게 회색 바탕에 올려 보내고, 글자 색은 그림의 평균 색으로 정함
      const prep=await Promise.all(logos.map(async l=>{
        const img=new Image(); img.src=l.src; await img.decode();
        const k=Math.min(1,600/img.naturalWidth), c=document.createElement("canvas"); c.width=Math.max(8,Math.round(img.naturalWidth*k)+24); c.height=Math.max(8,Math.round(img.naturalHeight*k)+24);
        const x=c.getContext("2d"); x.drawImage(img,12,12,c.width-24,c.height-24);
        const d=x.getImageData(0,0,c.width,c.height).data; let r=0,g=0,b=0,n=0;
        for(let i=0;i<d.length;i+=4) if(d[i+3]>200){ r+=d[i]; g+=d[i+1]; b+=d[i+2]; n++; }
        x.globalCompositeOperation="destination-over"; x.fillStyle="#808080"; x.fillRect(0,0,c.width,c.height);
        return { url:c.toDataURL("image/jpeg",.9), color:n?"#"+[r,g,b].map(v=>Math.round(v/n).toString(16).padStart(2,"0")).join(""):recColors[0] };
      }));
      const items=await readLayerTexts(prep.map(p=>p.url));
      const f=fonts[fonts.length-1], made={};
      await Promise.all(logos.map(async (l,i)=>{ const t=items[i].text.trim(); if(!items[i].isText||!t) return;
        [made[l.id]]=await fitBoxLayers([{ id:nid(),type:"text",text:t,fontFamily:f?.value||f?.name||"'Arial Black',sans-serif",fontWeight:f?.weight||"900",color:prep[i].color,strokeColor:"#000000",strokeWidth:0,italic:false,letterSpacing:0,textAlign:"center",
          box:{x:l.x,y:l.y,w:l.width,h:l.height} }]); }));
      const n=Object.keys(made).length;
      if(n){ pushHist(); setLayers(ls=>ls.map(x=>made[x.id]||x)); setSel(null); pickIds(new Set()); }
      toast(n?`그림 ${n}개를 글자로 바꿨어요 (로고 ${logos.length-n}개는 그대로) · 틀리면 Ctrl+Z`:"글자로 된 그림을 찾지 못했어요. 로고만 있는 것 같아요",!!n);
    }catch(e){ toast(explain(e),false); }
    setReading(false);
  };
  // 등판 가운데 근처(±45px)에 있는 글자·로고를 옷 가운데 세로선에 정확히 맞춤. 소매·앞판처럼 멀리 있는 것은 그대로
  // 등판 묶음 = 옷 가운데 세로선에서 ±45px 안에 있는 것(옷만 한 큰 그림은 빼고). 그림은 투명한 여백이 있어서 상자가 아니라 실제로 보이는 부분으로 잼
  // kind: 묶음의 줄 수로 1줄 / 2줄 / 스폰등판(3줄 이상)을 가림
  const backGroup = async () => {
    const g=[], rows=[]; let top=Infinity;
    for(const el of document.querySelectorAll("[data-lid]")){ const r=el.getBoundingClientRect(), p=el.parentElement.getBoundingClientRect(), k=PW/p.width;
      if(r.height*k>250) continue;
      const im=el.querySelector("img"), b=im?await inkBox(im.src):[0,0,1,1];
      const dx=backRef.current.x-((r.left+r.width*(b[0]+b[2])/2)-p.left)*k, t=(r.top+r.height*b[1]-p.top)*k, bt=(r.top+r.height*b[3]-p.top)*k;
      if(Math.abs(dx)<=45){ g.push([el.dataset.lid,Math.abs(dx)>=2?dx:0]); top=Math.min(top,t); rows.push([t,bt]); } }
    // 세로로 겹치는 것은 같은 줄
    rows.sort((a,b)=>a[0]-b[0]); let n=0, end=-Infinity;
    for(const [t,bt] of rows){ if(t>=end-2) n++; end=Math.max(end,bt); }
    return { g, top, kind:Math.min(3,n) };
  };
  const KIND = {1:"1줄",2:"2줄",3:"스폰등판"};
  const centerBack = async byHand => {
    // 버튼으로 누르면 묶음의 맨 윗줄을 그 종류의 시작 높이(기억해 둔 기준, 없으면 이름 1줄 버튼이 놓는 높이)에 맞춰 통째로 올리거나 내림
    const {g,top,kind}=await backGroup();
    let dy=byHand===true&&g.length ? backRef.current.y+(topsRef.current[kind]||0)-top : 0; if(Math.abs(dy)<2) dy=0;
    const mv=Object.fromEntries(g.filter(([,dx])=>dx||dy)), n=Object.keys(mv).length;
    if(!n){ if(byHand===true) toast(g.length?`이미 ${KIND[kind]} 자리에 맞아요`:"등판에 글자나 로고가 없어요"); return; }
    setLayers(ls=>{ historyRef.current=[...historyRef.current.slice(-(MAX_HISTORY-1)),ls]; return ls.map(l=>l.id in mv?{...l,x:l.x+mv[l.id],y:l.y+dy}:l); });
    toast(dy?`${KIND[kind]} 자리에 맞췄어요 (${dy>0?"아래로":"위로"} ${Math.round(Math.abs(dy))})${topsRef.current[kind]==null?" · 기준을 아직 안 기억해서 기본 높이":""} · Ctrl+Z`:`등판 글자·로고 ${n}개를 옷 가운데로 맞췄어요 · 되돌리려면 Ctrl+Z`);
  };
  // 지금 시안의 등판 시작 높이를 그 종류(1줄/2줄/스폰등판)의 기준으로 기억. 옷 등판 자리에서의 거리로 저장해서 유니폼이 바뀌어도 같은 자리
  const rememberTop = async () => {
    const {g,top,kind}=await backGroup();
    if(!g.length){ toast("등판에 글자나 로고가 없어요",false); return; }
    if(!window.confirm(`지금 시안은 "${KIND[kind]}" 입니다.\n이 높이를 ${KIND[kind]} 시안의 시작점 기준으로 기억할까요?\n(앞으로 "등판 자리 맞춤"이 ${KIND[kind]} 시안을 이 높이에 맞춥니다)`)) return;
    topsRef.current={...topsRef.current,[kind]:Math.round(top-backRef.current.y)};
    toast(await sv("ds:__backTops",topsRef.current) ? `${KIND[kind]} 시작점을 기억했어요` : "기억하지 못했어요", true);
  };
  const addText = (preset) => {
    const id=nid();
    // 현재 등록된 폰트 중 마지막(가장 최근) 폰트 사용
    const lastFont = fonts[fonts.length-1];
    const fontFamily = lastFont?.value || lastFont?.name || "'Arial Black',sans-serif";
    const fontWeight = lastFont?.weight || "900";
    setLayers(p=>[...p,{ id,type:"text",text:preset,x:PW/2,y:PH/2-25,fontSize:52,fontFamily,fontWeight,color:recColors[0],strokeColor:"#000000",strokeWidth:3,italic:false,letterSpacing:2,textAlign:"center" }]);
    setSel(id); setRTab("props");
  };

  // ── 등판 레이아웃 템플릿 ──
  // 캔버스(720×450) 기준: 등판 중심 x≈540(오른쪽 패널 중앙), y≈265
  // 이미지 기준: 등판 텍스트 위치 (캔버스 720x450) — 실측값 x=553, y=115
  const BACK_X = back.x;
  const BACK_Y = back.y;
  const recColors = back.dark ? ["#ffffff","#fde047","#7dd3fc","#f9a8d4"] : ["#111827","#1e3a8a","#b91c1c","#065f46"];
  // 유니폼 그림에서 등판(오른쪽 옷)의 가운데와 바탕 밝기를 찾음. 못 찾으면 기본 자리
  useEffect(()=>{
    if(!mockup) return;
    let off=false; const img=new Image(); img.crossOrigin="anonymous";
    img.onload=()=>{
      if(off) return;
      const nb={x:553,y:90,dark:true};
      try{
        const W=180,H=112,k=PW/W, c=document.createElement("canvas"); c.width=W; c.height=H;
        const g=c.getContext("2d",{willReadFrequently:true}); g.drawImage(img,0,0,W,H);
        const d=g.getImageData(0,0,W,H).data, px=(x,y)=>{ const i=(y*W+x)*4; return [d[i],d[i+1],d[i+2],d[i+3]]; };
        const bg=px(1,1), on=(x,y)=>{ const q=px(x,y); return q[3]<40 ? bg[3]>=40 : bg[3]<40 || Math.abs(q[0]-bg[0])+Math.abs(q[1]-bg[1])+Math.abs(q[2]-bg[2])>40; };
        const col=x=>{ let n=0; for(let y=0;y<H;y++) if(on(x,y)) n++; return n>2; };
        let s0=W/2; while(s0<W && col(s0)) s0++;
        let x0=W,x1=0,y0=H,y1=0;
        for(let y=0;y<H;y++) for(let x=s0;x<W;x++) if(on(x,y)){ x0=Math.min(x0,x); x1=Math.max(x1,x); y0=Math.min(y0,y); y1=Math.max(y1,y); }
        if((x1-x0)*k>150 && (y1-y0)*k>200){ nb.x=Math.round((x0+x1+1)/2*k); nb.y=Math.round((y0+(y1-y0)*0.16)*k); }
        let r=0,gg=0,b=0,n=0; const ax=Math.round(nb.x/k), ay=Math.round((nb.y+25)/k);
        for(let y=ay-5;y<=ay+5;y++) for(let x=ax-10;x<=ax+10;x++){ const q=px(x,y); r+=q[0]; gg+=q[1]; b+=q[2]; n++; }
        nb.dark=(0.299*r+0.587*gg+0.114*b)/n<150;
      }catch(e){}
      const ob=backRef.current; backRef.current=nb; setBack(nb);
      if(switchRef.current){
        switchRef.current=false;
        const dx=nb.x-ob.x, dy=nb.y-ob.y;
        if(Math.abs(dx)>3||Math.abs(dy)>3){
          setLayers(ls=>{ historyRef.current=[...historyRef.current.slice(-(MAX_HISTORY-1)),ls]; return ls.map(l=>({...l,x:l.x+dx,y:l.y+dy})); });
          toast("글자를 새 유니폼의 등판 자리로 옮겼어요");
        }
      }
    };
    img.src=mockup;
    return ()=>{ off=true; };
  },[mockup]);

  // 현재 폰트 목록에서 사용할 폰트 결정 (커스텀 폰트 우선, 없으면 빌트인 마지막)
  const getActiveFont = () => {
    const builtinNames = new Set(BUILTIN_FONTS.map(f=>f.name));
    const custom = fonts.filter(f=>!builtinNames.has(f.name));
    const target = custom.length ? custom[custom.length-1] : fonts[fonts.length-1];
    return { family: target?.value||target?.name||"'Arial Black',sans-serif", weight: target?.weight||"400" };
  };

  // 등판 1줄: 영문명 한 줄 — 등판 중앙 배치, 크기 25, 현재 폰트
  const addBackPanel1 = () => {
    const id = nid();
    const {family, weight} = getActiveFont();
    setLayers(p=>[...p,{
      id, type:"text", text:"YU NA RAE",
      x:BACK_X, y:BACK_Y,
      fontSize:25, fontFamily:family, fontWeight:weight,
      color:recColors[0], strokeColor:"#000000", strokeWidth:0,
      italic:false, letterSpacing:0, textAlign:"center", scaleX:1, fitW:160,
    }]);
    setSel(id); setRTab("props");
  };

  // 등판 2줄: 한글명(위) + 영문명(아래) 두 줄 — 등판 중앙 배치
  const addBackPanel2 = () => {
    const id1=nid(), id2=nid();
    const {family, weight} = getActiveFont();
    const base = { type:"text", x:BACK_X, fontFamily:family, fontWeight:weight,
      color:recColors[0], strokeColor:"#000000", strokeWidth:0,
      italic:false, letterSpacing:0, textAlign:"center", scaleX:1, fitW:160 };
    setLayers(p=>[...p,
      {...base, id:id1, text:"홍길동",    fontSize:25, y:BACK_Y},
      {...base, id:id2, text:"YU NA RAE", fontSize:25, y:BACK_Y+34},
    ]);
    setSel(id1); setRTab("props");
    toast("등판 2줄 레이아웃 추가!");
  };

  // 스폰 등판: 저장된 "스폰등판" 시안(TBALANCE 로고 · 이름 · 큰 로고)의 레이어를 위치·글꼴·크기 그대로 놓음
  // ponytail: 그 시안을 본으로 씀. 시안을 지우거나 고치면 여기도 바뀜 → 필요해지면 따로 떼어 보관
  const addSponBack = async () => {
    const d=await loadDesign("스폰등판");
    if(!d?.layers?.length){ toast("스폰 등판 본(작업 내역의 '스폰등판' 시안)을 찾지 못했어요",false); return; }
    const add=d.layers.map(l=>({...l,id:nid()}));
    pushHist(); setLayers(p=>[...p,...add]);
    const name=add.find(l=>l.type==="text"); if(name){ setSel(name.id); pickIds(new Set([name.id])); setRTab("props"); }
    setTimeout(centerBack,400);
    toast("스폰 등판을 놓았어요 · 이름을 더블클릭해서 고치세요");
  };
  // ── 목업 라이브러리: 여러 파일 추가
const addToLib = async (files) => {
  const arr = Array.from(files).filter(f=>f.type.startsWith("image/"));
  if(!arr.length) return;
  const total = arr.length;
  let savedCount=0;
  const newItems=[];
  for(let i=0; i<arr.length; i++){
    const file = arr[i];
    const name = file.name.replace(/\.[^/.]+$/,"");
    setUpProg({current:i+1, total, name});
    try{
      const path = `mockup_lib/${name}_${Date.now()}`;
      const url  = await uploadImage(file, path);
      newItems.push({name, url});
      savedCount++;
    }catch(e){ console.warn(`업로드 실패: ${file.name}`, e); }
  }
  setUpProg(null);
  if(!newItems.length){ toast("업로드 실패", false); return; }
  // setState 순수하게: sv 호출은 mockupLib useEffect가 자동 처리
  setLib(prev => {
    const map = Object.fromEntries(prev.map(x=>[x.name,x]));
    newItems.forEach(x=>{ map[x.name]=x; });
    return Object.values(map);
  });
  toast(`${savedCount}개 이미지 등록 완료!`);
};
const selectFromLib = (name) => {
  setSelLib(name);
  const item = mockupLib.find(x=>x.name===name);
  if(item){ const m=item.url||item.src; if(m!==mockup) switchRef.current=true; setMockup(m); }
};

  const curClub = saves.find(x=>x.custName===custName)?.club || openClub || custName.trim() || "공통";
  const placeLogo = async (src) => {
    const img = new Image(); img.src = src; await img.decode();
    const ratio=img.width/img.height; const w=Math.min(150,img.width); const h=w/ratio;
    const id=nid(); setLayers(p=>[...p,{id,type:"logo",src,x:PW/2-w/2,y:PH/2-h/2,width:w,height:h}]);
    setSel(id); setRTab("props");
  };
  const addLogo = async (file) => {
    if(!file)return;
    try{
      const src = await shrinkImage(file, 800);
      await placeLogo(src);
      if(logos.some(g=>g.club===curClub&&g.name===file.name)) return;
      const g={id:"lg"+Date.now().toString(36),name:file.name,club:curClub};
      if(!(await sv("ds:logoimg:"+g.id,src))) return;
      const n=[...logos,g]; setLogos(n); setLogoImgs(m=>({...m,[g.id]:src})); sv("ds:__logos",n);
    }catch(e){ toast("로고를 불러오지 못했습니다",false); }
  };
  const delLogo = g => {
    if(!confirm(`보관함에서 "${g.name}" 로고를 지울까요? 이미 시안에 넣은 로고는 그대로 남습니다.`)) return;
    const n=logos.filter(x=>x.id!==g.id); setLogos(n); sv("ds:__logos",n);
    deleteDoc(doc(db,"storage",("ds:logoimg:"+g.id).replace(/[:/]/g,"_"))).catch(()=>{});
  };
  const shownLogos = allLogos ? logos : logos.filter(g=>g.club===curClub);
  useEffect(()=>{
    shownLogos.filter(g=>!(g.id in logoImgs)).forEach(g=>ld("ds:logoimg:"+g.id,null).then(src=>setLogoImgs(m=>({...m,[g.id]:src}))));
  },[logos,curClub,allLogos]);
  // ── 폰트 다중 등록: IndexedDB(로컬캐시) + Firebase Storage(다른기기) + 로딩바
  const loadFonts = async(files) => {
    const arr = Array.from(files).filter(f=>/\.(ttf|otf|woff|woff2)$/i.test(f.name));
    if(!arr.length) return;
    const total = arr.length;
    let successCount = 0;
    const newFonts = [];
    for(let i=0; i<arr.length; i++){
      const file = arr[i];
      const name = file.name.replace(/\.[^/.]+$/,"");
      setFontProg({current:i+1, total, name, pct:0});
      try{
        // 1) ArrayBuffer 읽기
        const buf = await file.arrayBuffer();
        // 2) IndexedDB에 바이너리 저장 (새로고침 복원용 - CORS 없음)
        await idbSet("font:"+name, buf);
        // 3) FontFace 즉시 적용
        const ff = new FontFace(name, buf, {weight:"400"});
        await ff.load();
        document.fonts.add(ff);
        setFontProg({current:i+1, total, name, pct:60});
        // 4) 서버(Firestore)에 나눠 저장 (다른 기기 공유용)
        let chunks;
        try{
          chunks = await fileSave("ds:fontfile:"+name, buf);
          setFontProg({current:i+1, total, name, pct:100});
        }catch(e){ console.warn("폰트 서버 저장 실패 (이 기기에는 유지됨):",e); }
        newFonts.push({name, value:name, weight:"400", chunks});
        successCount++;
      }catch(e){
        console.error("폰트 로드 실패:",file.name,e);
      }
    }
    setFontProg(null);
    if(!newFonts.length){ toast("폰트 등록 실패", false); return; }
    setFonts(prev=>{
      const existing = new Set(prev.map(f=>f.name));
      const added = newFonts.filter(f=>!existing.has(f.name));
      return [...prev, ...added];
    });
    toast(`폰트 ${successCount}개 등록 완료!${newFonts.every(f=>f.chunks)?" ☁️":" ⚠️ 이 컴퓨터에만 저장됨"}`);
  };

  const onLayerMD = (e,id,mode="move") => {
    e.preventDefault(); e.stopPropagation();
    const isShift = e.shiftKey;
    // Shift+클릭: 멀티셀렉트 토글 (selIdsRef 즉시 동기화)
    let nextIds;
    if(isShift){
      nextIds = new Set(selIdsRef.current);
      nextIds.has(id) ? nextIds.delete(id) : nextIds.add(id);
    } else {
      // 이미 여러 개 골라 둔 것 중 하나를 잡으면 묶음 그대로 끌고, 안 끌고 떼면 그때 하나만 고름(onMU)
      nextIds = selIdsRef.current.size>1 && selIdsRef.current.has(id) ? selIdsRef.current : new Set([id]);
    }
    setSelIds(nextIds);
    selIdsRef.current = nextIds;
    setSel(id);

    if(mode !== "move" && mode !== "resize") return;
    const layer = layers.find(l=>l.id===id);
    if(!layer) return;
    const rect = prevRef.current.getBoundingClientRect();
    const s = rect.width/prevRef.current.offsetWidth;
    let snap = null;
    if(mode==="move" && nextIds.size===1){
      const box = el => { const r=el.getBoundingClientRect(); return { l:(r.left-rect.left)/s-prevRef.current.clientLeft, t:(r.top-rect.top)/s-prevRef.current.clientTop, w:r.width/s, h:r.height/s }; };
      const me = box(prevRef.current.querySelector(`[data-lid="${id}"]`));
      snap = { offL:me.l-layer.x, offT:me.t-layer.y, w:me.w, h:me.h, vx:[PW/2,BACK_X], hy:[PH/2] };
      prevRef.current.querySelectorAll("[data-lid]").forEach(el=>{
        if(el.dataset.lid===id) return;
        const b=box(el); snap.vx.push(b.l+b.w/2,b.l,b.l+b.w); snap.hy.push(b.t+b.h/2,b.t,b.t+b.h);
      });
    }

    // 드래그 시작 시 선택된 모든 레이어의 원점 즉시 저장 → 간격 보존 핵심
    const multiOrigins = {};
    nextIds.forEach(lid => {
      const la = layers.find(x=>x.id===lid);
      if(la) multiOrigins[lid] = { ox: la.x, oy: la.y };
    });

    // Undo 스냅샷: 드래그 시작 전 레이어 상태 저장
    historyRef.current = [...historyRef.current.slice(-(MAX_HISTORY-1)), [...layers]];

    dragRef.current = {
      id, mode,
      shiftLock: isShift,
      sx: (e.clientX - rect.left)/s,
      sy: (e.clientY - rect.top)/s,
      snap,
      ox: layer.x, oy: layer.y,
      ow: layer.width||0, oh: layer.height||0,
      multiOrigins,
    };
  };
  const onMM = useCallback((e) => {
    if(!dragRef.current || !prevRef.current) return;
    const rect = prevRef.current.getBoundingClientRect();
    const s = rect.width/prevRef.current.offsetWidth;
    const cx = (e.clientX - rect.left)/s, cy = (e.clientY - rect.top)/s;
    let dx = cx - dragRef.current.sx,  dy = cy - dragRef.current.sy;
    const shiftNow = e.shiftKey || dragRef.current.shiftLock;
    if(dragRef.current.marq){ setMarq({x:Math.min(cx,dragRef.current.sx),y:Math.min(cy,dragRef.current.sy),w:Math.abs(dx),h:Math.abs(dy)}); return; }
    if(dragRef.current.mode==="gscale"){
      // 아래 점: 위쪽 가운데를 붙잡고 아래로, 위 점: 아래쪽 가운데를 붙잡고 위로. 글자 크기·자간·외곽선·줄 간격이 같은 비율로 변함
      const d=dragRef.current, f=Math.max(.2,(d.box.h+(d.edge==="b"?dy:-dy))/d.box.h), ax=d.box.x+d.box.w/2, ay=d.edge==="b"?d.box.y:d.box.y+d.box.h;
      setLayers(ls=>ls.map(l=>{ const o=d.orig[l.id]; if(!o) return l;
        const n={...l,x:ax+(o.x-ax)*f,y:ay+(o.y-ay)*f}; if(o.strokeWidth) n.strokeWidth=o.strokeWidth*f;
        if(o.type==="text"){ n.fontSize=Math.round(o.fontSize*f*10)/10; n.letterSpacing=(o.letterSpacing||0)*f; if(o.fitW) n.fitW=o.fitW*f; }
        else { n.width=o.width*f; n.height=o.height*f; }
        return n; }));
      return;
    }
    if(Math.abs(dx)+Math.abs(dy)>2) dragRef.current.moved=true;
    setMoving(true);

    if(dragRef.current.mode === "resize"){
      upd(dragRef.current.id, {
        width:  Math.max(30, dragRef.current.ow + dx),
        height: Math.max(30, dragRef.current.oh + dy),
      });
      return;
    }

    // move: selIdsRef.current 직접 읽어 setSelIds 중첩 없이 처리
    const ids     = selIdsRef.current.size > 0 ? selIdsRef.current : new Set([dragRef.current.id]);
    const origins = dragRef.current.multiOrigins;

    // 맞춤 안내선: 가운데·가장자리가 기준선 5px 안에 들어오면 붙임
    const sn = dragRef.current.snap; let gv=null, gh=null;
    if(sn && !e.altKey){
      const L=dragRef.current.ox+dx+sn.offL, T=dragRef.current.oy+dy+sn.offT;
      const hit = (pts,lines) => { for(const v of lines){ const q=pts.find(q=>Math.abs(q-v)<5); if(q!==undefined) return [v,v-q]; } return null; };
      const hv = !shiftNow && hit([L+sn.w/2,L,L+sn.w],sn.vx); if(hv){ gv=hv[0]; dx+=hv[1]; }
      const hh = hit([T+sn.h/2,T,T+sn.h],sn.hy);              if(hh){ gh=hh[0]; dy+=hh[1]; }
    }
    setGuides(g => g.v===gv&&g.h===gh ? g : {v:gv,h:gh});

    setLayers(ls => ls.map(l => {
      if(!ids.has(l.id)) return l;
      const orig = origins[l.id];
      if(!orig) return l;
      // 각 레이어를 드래그 시작 원점 기준으로 이동 → 상대 간격 완벽 보존
      return shiftNow
        ? { ...l, y: orig.oy + dy }              // Shift: X 고정, Y만
        : { ...l, x: orig.ox + dx, y: orig.oy + dy }; // 일반: X·Y 동시
    }));
  }, []);
  const onMU = useCallback(() => {
    const d=dragRef.current;
    if(d?.marq){
      // 빈 곳에서 끈 네모에 걸친 것을 모두 고름
      const rect=prevRef.current.getBoundingClientRect(), s=rect.width/prevRef.current.offsetWidth, m=marqRef.current, ids=new Set();
      if(m && m.w+m.h>6){
        prevRef.current.querySelectorAll("[data-lid]").forEach(el=>{ const r=el.getBoundingClientRect(), l=(r.left-rect.left)/s, t=(r.top-rect.top)/s;
          if(l<m.x+m.w && l+r.width/s>m.x && t<m.y+m.h && t+r.height/s>m.y) ids.add(el.dataset.lid); });
        skipClick.current=true; setSelIds(ids); selIdsRef.current=ids; setSel(ids.size?[...ids].at(-1):null);
      }
      setMarq(null);
    } else if(d?.mode==="gscale"){ skipClick.current=true; setTimeout(()=>{ skipClick.current=false; },0);
    } else if(d && !d.moved && !d.shiftLock && d.mode==="move" && selIdsRef.current.size>1){ const one=new Set([d.id]); setSelIds(one); selIdsRef.current=one; }
    dragRef.current = null; setMoving(false); setGuides({v:null,h:null});
  }, []);
  useEffect(()=>{ window.addEventListener("pointermove",onMM); window.addEventListener("pointerup",onMU); return()=>{ window.removeEventListener("pointermove",onMM); window.removeEventListener("pointerup",onMU); }; },[onMM,onMU]);
  const renderCanvas = async(scale=2, ls=layers, mk=mockup) => {
    await Promise.all(ls.filter(l=>l.type==="text").map(l=>document.fonts.load(`${l.fontWeight||"bold"} 20px ${l.fontFamily}`,l.text).catch(()=>{})));
    const cv=document.createElement("canvas"); cv.width=PW*scale; cv.height=PH*scale;
    const ctx=cv.getContext("2d");
    if(mk){ const img=new Image(); img.src=mk; await new Promise(r=>{img.onload=r;img.onerror=r;}); ctx.drawImage(img,0,0,cv.width,cv.height); }
    else{ ctx.fillStyle="#1a1a2e"; ctx.fillRect(0,0,cv.width,cv.height); }
    for(const l of ls){
      if(l.type==="text"){
        const fs=l.fontSize*scale; const style=l.italic?"italic ":"";
        ctx.font=`${style}${l.fontWeight||"bold"} ${fs}px ${l.fontFamily}`;
        ctx.textBaseline="alphabetic"; ctx.textAlign="center"; ctx.letterSpacing=((l.letterSpacing||0)*scale)+"px";
        const m=ctx.measureText(l.text), al=l.textAlign||"center", boxW=m.width+4*scale;
        const cx=l.x*scale+(al==="center"?0:al==="right"?-boxW/2:boxW/2);
        const by=l.y*scale+(1.1*fs-(m.fontBoundingBoxAscent+m.fontBoundingBoxDescent))/2+m.fontBoundingBoxAscent;
        ctx.save(); ctx.translate(cx,by); ctx.scale(fitScale(l),1);
        if(l.strokeWidth>0){ ctx.strokeStyle=l.strokeColor; ctx.lineWidth=l.strokeWidth*scale; ctx.lineJoin="round"; ctx.strokeText(l.text,0,0); }
        ctx.fillStyle=l.color; ctx.fillText(l.text,0,0);
        ctx.restore();
      } else if(l.type==="logo"){
        const o=await logoPaint(l);
        if(o){ const pd=o.pad*l.width; ctx.drawImage(o.cv,(l.x-pd)*scale,(l.y-pd)*scale,(l.width+2*pd)*scale,(l.height+2*pd)*scale); }
        else { const img=new Image(); img.src=l.src; await new Promise(r=>{img.onload=r;img.onerror=r;});
        ctx.drawImage(img,l.x*scale,l.y*scale,l.width*scale,l.height*scale); }
      }
    }
    return cv;
  };
  const rosterRows = t => t.split("\n").map(r=>r.split(/\t|,|\//).map(c=>c.trim()).filter(Boolean)).filter(r=>r.length).slice(0,100);
  const rosterLayers = (row,map) => layers.map(l=>{ const i=map.indexOf(l.id); return i>=0&&row[i]?{...l,text:row[i],fitW:l.fitW||Math.max(160,textW(l)*(l.scaleX||1))}:l; });
  const rosterRun = useRef(0);
  useEffect(()=>{
    if(!roster) return;
    const t=setTimeout(async()=>{
      const run=++rosterRun.current, prev=[];
      for(const row of rosterRows(roster.text)){
        const cv=await renderCanvas(0.6,rosterLayers(row,roster.map));
        if(run!==rosterRun.current) return;
        prev.push({row,url:cv.toDataURL("image/jpeg",0.85)});
      }
      setRoster(r=>r&&{...r,prev});
    },500);
    return ()=>clearTimeout(t);
  },[roster?.text, roster?.map.join("|")]);
  const rosterDownload = async(rows)=>{
    for(const row of rows){
      const cv=await renderCanvas(2,rosterLayers(row,roster.map));
      const a=document.createElement("a"); a.href=cv.toDataURL("image/png"); a.download=`${custName||"등판시안"}_${row[0]}.png`; a.click();
      await new Promise(r=>setTimeout(r,300));
    }
    toast(`${rows.length}장 내려받기 완료!`);
  };
  const download = async()=>{ const cv=await renderCanvas(2); const a=document.createElement("a"); a.href=cv.toDataURL("image/png"); a.download=`${custName||"등판시안"}.png`; a.click(); toast("다운로드 완료!"); };
  const copy = async()=>{ try{ const cv=await renderCanvas(2); cv.toBlob(async b=>{ await navigator.clipboard.write([new ClipboardItem({"image/png":b})]); toast("클립보드 복사 완료!"); }); }catch{ toast("복사 실패",false); } };
  const fitBoxLayers = (ls) => Promise.all(ls.map(async l=>{
    if(!l.box) return l;
    const {box,...r}=l, font=`${l.fontWeight||"400"} 100px ${l.fontFamily}`;
    await document.fonts.load(font,l.text).catch(()=>{});
    const ctx=document.createElement("canvas").getContext("2d");
    ctx.font=font; ctx.textBaseline="alphabetic";
    const m=ctx.measureText(l.text);
    const k=box.h/(m.actualBoundingBoxAscent+m.actualBoundingBoxDescent);
    const base=(110-(m.fontBoundingBoxAscent+m.fontBoundingBoxDescent))*k/2+m.fontBoundingBoxAscent*k;
    const sx=box.w/((m.actualBoundingBoxLeft+m.actualBoundingBoxRight)*k);
    return {...r,fontSize:Math.round(k*1000)/10,scaleX:Math.round(Math.min(1.5,Math.max(.6,sx))*100)/100,x:box.x+box.w/2,y:box.y-(base-m.actualBoundingBoxAscent*k)};
  }));
  const saveCust = async()=>{
    if(!custName.trim()){ toast("거래처명 입력 필요",false); return; }
    const k = custName.trim();
    const savedAt = new Date().toLocaleString("ko-KR",{year:"2-digit",month:"2-digit",day:"2-digit",hour:"2-digit",minute:"2-digit"});
    const old = saves.find(x=>x.key===k);
    const meta = { ...old, key:k, custName:k, savedAt, layerCount:layers.length, club:old?.club||openClub||k };
    // 전체 데이터 저장 (mockup URL + layers 전체 속성)
    // 수정 기록: 덮어쓰기 전 모양을 5칸에 돌려 가며 남김
    const prev = old && await ld(`ds:cust:${k}`,null);
    if(prev && JSON.stringify(prev.layers)!==JSON.stringify(layers)){
      const vl=await ld(`ds:verlist:${k}`,[]), slot=((vl[0]?.slot??-1)+1)%5;
      if(await sv(`ds:ver:${k}:${slot}`,prev)) await sv(`ds:verlist:${k}`,[{slot,savedAt:prev.savedAt||old.savedAt,layerCount:(prev.layers||[]).length},...vl.filter(v=>v.slot!==slot)]);
    }
    if(!(await sv(`ds:cust:${k}`, { mockup, layers, custName:k, savedAt, memo }))){ toast("저장 실패",false); return; }
    // 목록 업데이트 (동일 거래처명이면 덮어씀)
    const prevList = await ld("ds:__saves",[]);
    const filtered = prevList.filter(x=>(typeof x==="string"?x:x.key) !== k);
    const next = [meta, ...filtered]; // 최신이 맨 위
    thumbBusy.current.delete(k);
    await sv("ds:__saves", next);
    setSaves(next);
    toast(`💾 "${k}" 저장 완료! (${savedAt})`);
  };
  const loadCust = async(k)=>{ try{
    const d=await loadDesign(k); if(!d)return;
    setMockup(d.mockup?.startsWith("fsimg:") ? await ld(d.mockup.slice(6),null) : d.mockup||null);
    const ls=await fitBoxLayers(d.layers||[]);
    setLayers(ls);
    setCN(d.custName||k);
    setMemo(d.memo||"");
    setSel(null); setSelIds(new Set());
    toast(`📂 "${d.custName||k}" 불러오기 완료!`);
    setTimeout(centerBack,800);
    return ls;
  }catch(e){ console.error(e); toast("불러오기 실패",false); } };
  // ── 작업 내역: 최근에 저장한 순서(목록 맨 앞이 가장 최근) + 미리보기 그림은 보이는 것만 차례로 만듦
  const histList = hist ? saves.filter(x=>typeof x!=="string"&&[x.custName,x.club,x.uniform,x.lines].join(" ").toLowerCase().includes(hist.q.toLowerCase())).slice(0,hist.n) : [];
  useEffect(()=>{
    if(!hist) return;
    let off=false;
    (async()=>{
      for(const m of histList){
        if(off) return;
        if(thumbBusy.current.has(m.key)) continue;
        thumbBusy.current.add(m.key);
        let u="";
        try{
          const d=await loadDesign(m.key);
          let mk=d?.mockup||null;
          if(mk?.startsWith("fsimg:")){ if(!mkCache.current.has(mk)) mkCache.current.set(mk,ld(mk.slice(6),null)); mk=await mkCache.current.get(mk); }
          u=(await renderCanvas(0.45,await fitBoxLayers(d?.layers||[]),mk)).toDataURL("image/jpeg",0.75);
        }catch(e){}
        setThumbs(t=>({...t,[m.key]:u}));
      }
    })();
    return ()=>{ off=true; };
  },[!!hist,hist?.q,hist?.n,saves]);

  // ── 3단계: 수정 기록 · 고객 확인용 · 작업지시서 · 주문 등록 · 추가 주문
  const openVers = async()=>{ const k=custName.trim(); if(!k){ toast("먼저 시안을 열거나 저장해 주세요",false); return; } setVers(await ld(`ds:verlist:${k}`,[])); };
  const restoreVer = async v=>{
    const d=await ld(`ds:ver:${custName.trim()}:${v.slot}`,null); if(!d) return;
    pushHist();
    setMockup(d.mockup?.startsWith("fsimg:") ? await ld(d.mockup.slice(6),null) : d.mockup||null);
    setLayers(await fitBoxLayers(d.layers||[])); setMemo(d.memo||""); setSel(null); setSelIds(new Set()); setVers(null);
    setTimeout(centerBack,800);
    toast("예전 모양으로 되돌렸어요. 저장을 눌러야 반영돼요");
  };
  const sheetInfo = ()=>{ const m=saves.find(x=>x.key===custName.trim()); return {m, club:m?.club||openClub||custName.trim()||"거래처 미정", uniform:m?.uniform||"", lines:m?.lines||""}; };
  const confirmSheet = async()=>{
    const d=await renderCanvas(2), tl=layers.filter(l=>l.type==="text"&&l.text.trim()), info=sheetInfo();
    const F="'Pretendard','Malgun Gothic',sans-serif", top=120, rows=Math.ceil(tl.length/2), W=d.width;
    const cv=document.createElement("canvas"); cv.width=W; cv.height=top+d.height+110+(rows?80+rows*46:0)+(memo?50:0);
    const c=cv.getContext("2d"); c.fillStyle="#ffffff"; c.fillRect(0,0,cv.width,cv.height); c.textBaseline="middle";
    c.fillStyle="#111827"; c.font=`700 40px ${F}`; c.fillText(`${info.club} 등판 시안`,40,50,W-80);
    c.fillStyle="#6b7280"; c.font=`400 24px ${F}`; c.fillText([info.uniform,info.lines,new Date().toLocaleDateString("ko-KR")].filter(Boolean).join("  ·  "),40,95,W-80);
    c.drawImage(d,0,top);
    let y=top+d.height+45;
    if(rows){
      c.fillStyle="#111827"; c.font=`700 28px ${F}`; c.fillText("들어가는 글자 · 철자와 띄어쓰기를 확인해 주세요",40,y);
      c.font=`400 28px ${F}`; tl.forEach((l,i)=>c.fillText(`${i+1}. ${l.text}`,40+(i%2)*(W/2-20),y+50+Math.floor(i/2)*46,W/2-60));
      y+=60+rows*46;
    }
    if(memo){ c.fillStyle="#374151"; c.font=`400 24px ${F}`; c.fillText(`메모: ${memo}`,40,y,W-80); y+=50; }
    c.fillStyle="#b91c1c"; c.font=`600 24px ${F}`;
    c.fillText("확인해 주신 뒤에 제작에 들어가며, 제작이 시작되면 수정이 어렵습니다.",40,y);
    c.fillText("보시는 화면에 따라 실제 색과 조금 다를 수 있습니다.",40,y+36);
    try{
      const b=await new Promise(r=>cv.toBlob(r,"image/png"));
      await navigator.clipboard.write([new ClipboardItem({"image/png":b})]);
      toast("확인용 그림을 복사했어요. 카톡 창에 Ctrl+V 로 붙여넣으세요");
    }catch{
      const a=document.createElement("a"); a.href=cv.toDataURL("image/png"); a.download=`${custName||"등판시안"}_확인용.png`; a.click(); toast("복사가 막혀 있어서 파일로 내려받았어요");
    }
  };
  const workSheet = async(rows=[])=>{
    const w=window.open("","_blank"); if(!w){ toast("새 창이 막혀 있어요. 이 사이트의 팝업을 허용해 주세요",false); return; }
    // ponytail: 1px=2.276mm 는 일러스트 100(L) 실제사이즈 한 쌍으로 맞춘 배율, 다른 사이즈는 비례로 달라짐
    const info=sheetInfo(), img=(await renderCanvas(2)).toDataURL("image/jpeg",0.9), cm=px=>(px*0.2276).toFixed(1);
    const esc=t=>String(t??"").replace(/[&<>"]/g,ch=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;"}[ch]));
    const sw=col=>`<span class="sw" style="background:${esc(col)}"></span>${esc(col)}`;
    const lr=layers.map((l,i)=>{
      if(l.type!=="text") return `<tr><td>${i+1}</td><td>로고</td><td colspan="4">그림</td><td>${cm(l.width)} × ${cm(l.height)}</td></tr>`;
      const wpx=textW(l)*fitScale(l), m=_mctx.measureText(l.text);
      return `<tr><td>${i+1}</td><td>글자</td><td><b>${esc(l.text)}</b></td><td>${esc(l.fontFamily)} ${esc(l.fontWeight||"")}${l.italic?" 기울임":""}</td><td>${sw(l.color)}</td><td>${l.strokeWidth?sw(l.strokeColor)+" "+l.strokeWidth+"px":"없음"}</td><td>${cm(wpx)} × ${cm(m.actualBoundingBoxAscent+m.actualBoundingBoxDescent)}</td></tr>`;
    }).join("");
    const cols=Math.max(0,...rows.map(r=>r.length));
    const rr=rows.length ? `<h2>명단 ${rows.length}명</h2><table><tr><th>번호</th>${Array.from({length:cols},(_,i)=>`<th>${i+1}번째 칸</th>`).join("")}<th>확인</th></tr>${rows.map((r,i)=>`<tr><td>${i+1}</td>${Array.from({length:cols},(_,j)=>`<td>${esc(r[j]||"")}</td>`).join("")}<td></td></tr>`).join("")}</table>` : "";
    w.document.write(`<!doctype html><meta charset="utf-8"><title>작업지시서 ${esc(info.club)}</title><style>*{-webkit-print-color-adjust:exact;print-color-adjust:exact}body{font-family:'Malgun Gothic',sans-serif;color:#111;margin:24px}h1{font-size:20px;margin:0 0 6px}h2{font-size:14px;margin:14px 0 6px}p{margin:2px 0;font-size:13px}img{display:block;width:100%;max-width:720px;border:1px solid #ccc;margin:10px 0}table{border-collapse:collapse;width:100%;font-size:12px}th,td{border:1px solid #999;padding:5px 7px;text-align:left}th{background:#eee}.sw{display:inline-block;width:11px;height:11px;border:1px solid #666;margin-right:4px;vertical-align:-1px}@page{size:A4;margin:12mm}</style>
<h1>등판 인쇄 작업지시서</h1><p><b>거래처</b> ${esc(info.club)}</p><p><b>유니폼</b> ${esc(info.uniform||"미정")}${info.lines?" · "+esc(info.lines):""}</p><p><b>시안 이름</b> ${esc(custName)}</p><p><b>작성일</b> ${new Date().toLocaleDateString("ko-KR")}</p>${memo?`<p><b>메모</b> ${esc(memo)}</p>`:""}
<img src="${img}"><h2>글자와 로고</h2><table><tr><th>번호</th><th>종류</th><th>내용</th><th>글꼴</th><th>글자색</th><th>외곽선</th><th>가로 × 세로 (cm)</th></tr>${lr}</table><p style="color:#555;margin-top:4px">크기는 100(L) 실제 크기를 기준으로 한 참고값입니다. 인쇄 전에 원본 파일로 다시 재 주세요.</p>${rr}`);
    w.document.close(); w.focus(); setTimeout(()=>w.print(),400);
  };
  const toOrder = async(rows=[],n=rows.length)=>{
    const {m,club}=sheetInfo();
    if(!m){ toast("먼저 시안을 저장해 주세요",false); return; }
    const code=(m.uniform||"").match(/y\d+-\d+/i)?.[0];
    const u=code && db.uniforms.find(x=>new RegExp(code+"(?!\\d)","i").test(x.name||""));
    const ag=db.agencies.find(a=>a.name===club), qty=n||"", uName=u?.name||m.uniform||"";
    if(!window.confirm(`"${club}" 주문을 단체복 주문 현황에 '시안확정'으로 올릴까요?\n유니폼: ${uName||"미정"}${qty?`\n수량: ${qty}벌`:""}`)) return;
    await db.sgo([{ id:gid(), createdAt:td(), customer:club, agencyId:ag?.id||"", newAgency:ag?null:{name:club,agType:"대리점",phone:"",bizNo:""}, contact:"",
      uniformName:uName||"-", uniformItems:[{lid:gid(),uniformId:u?.id||"",uniformName:uName,color:"",qty,shopPrice:u?Number(u.shopPrice||0):0}],
      qty, amount:qty&&u?qty*Number(u.shopPrice||0):"", designs:[m], status:"design_sent", orderedAt:"", expectedAt:"", arrivedAt:"",
      memo:[memo,rows.length?`명단: ${rows.map(r=>r.join(" ")).join(", ")}`:""].filter(Boolean).join("\n") }, ...db.groupOrders]);
    toast("단체복 주문 현황에 올렸어요");
  };
  const openFo = ()=>{ const info=sheetInfo(); setFo({text:"",rows:[],skipped:[],code:(info.uniform.match(/y\d+-\d+/i)||[""])[0],club:info.m?info.club:"",due:"",urgent:false,note1:"등판 내용 보내드리겠습니다.",note2:"확인 후 작업 부탁드립니다."}); };
  const foDownload = ()=>{
    const n=fo.rows.reduce((a,r)=>a+(Number(r.qty)||0),0);
    const a=document.createElement("a"); a.href=URL.createObjectURL(makeOrderXlsx(fo)); a.download=`${[fo.code,fo.club,n+"벌"].filter(Boolean).join(" ")} 주문서.xlsx`; a.click();
    setTimeout(()=>URL.revokeObjectURL(a.href),5000); toast("주문서 엑셀을 내려받았어요");
    foSave(true);
  };
  // ponytail: 주문서 전부를 문서 하나(fo:list)에 보관, 최근 100개까지. 더 필요하면 주문서마다 문서를 나누기
  const foSave = async sent=>{
    const {text,box,busy,err,keyEdit,...keep}=fo, now=new Date().toISOString();
    const e={...keep,id:fo.id||gid(),savedAt:now,sentAt:sent?now:fo.sentAt||""};
    const next=[e,...(await ld("fo:list",[])).filter(x=>x.id!==e.id)].slice(0,100);
    await sv("fo:list",next);
    setFo(f=>f&&({...f,id:e.id,sentAt:e.sentAt,box:f.box&&next}));
    if(!sent) toast("주문서를 보관함에 저장했어요");
  };
  const foBox = async()=>{ if(fo.box){ setFo(f=>({...f,box:null})); return; } const list=await ld("fo:list",[]); setFo(f=>f&&({...f,box:list})); };
  const foLoad = (e,copy)=>{
    if(fo.rows.length && !window.confirm("지금 표의 내용은 사라져요. 불러올까요?")) return;
    setFo(f=>({...f,...e,...(copy?{id:undefined,sentAt:"",due:"",urgent:false}:{}),text:"",box:null,err:""}));
  };
  const foDel = async e=>{
    if(!window.confirm(`"${[e.code,e.club].filter(Boolean).join(" ")}" 주문서를 보관함에서 지울까요? 되돌릴 수 없어요.`)) return;
    const next=(await ld("fo:list",[])).filter(x=>x.id!==e.id); await sv("fo:list",next);
    setFo(f=>f&&({...f,box:next,...(f.id===e.id?{id:undefined,sentAt:""}:{})}));
  };
  const reorder = async m=>{
    setHist(null); setOpenClub(m.club||m.custName);
    const ls=await loadCust(m.key);
    if(ls) setRoster({text:"",map:ls.filter(l=>l.type==="text").map(l=>l.id).slice(0,3),prev:[]});
  };
  const dupCust = async(k)=>{
    const name=(window.prompt("새 거래처 이름","")||"").trim(); if(!name) return;
    if(saves.some(x=>x.key===name)){ toast("같은 이름의 시안이 이미 있습니다",false); return; }
    const d=await loadDesign(k); if(!d) return;
    const savedAt = new Date().toLocaleString("ko-KR",{year:"2-digit",month:"2-digit",day:"2-digit",hour:"2-digit",minute:"2-digit"});
    if(!(await sv(`ds:cust:${name}`,{...d,custName:name,savedAt}))){ toast("복제 실패",false); return; }
    const o=saves.find(x=>x.key===k);
    const next=[{key:name,custName:name,savedAt,layerCount:(d.layers||[]).length,club:name,lines:o?.lines,uniform:o?.uniform},...(await ld("ds:__saves",[]))];
    await sv("ds:__saves",next); setSaves(next); setOpenClub(name); setClubQ("");
    await loadCust(name);
  };
  const delCust = async(k)=>{
    const list = await ld("ds:__saves",[]);
    const next = list.filter(x=>(typeof x==="string"?x:x.key) !== k);
    await sv("ds:__saves",next);
    setSaves(next);
    toast(`🗑 "${k}" 삭제됨`);
  };
  // ── 단축키: 되돌리기·지우기·복사·붙여넣기·복제·저장·방향키 ──
  const pushHist = () => { historyRef.current = [...historyRef.current.slice(-(MAX_HISTORY-1)), [...layers]]; };
  const selSet = () => { const ids=new Set(selIds); if(sel) ids.add(sel); return ids; };
  const pickIds = ids => { setSelIds(ids); selIdsRef.current=ids; };
  const removeSel = () => { const ids=selSet(); if(!ids.size) return; pushHist(); setLayers(layers.filter(l=>!ids.has(l.id))); setSel(null); pickIds(new Set()); };
  const pasteLayers = src => { if(!src.length) return; pushHist(); const cp=src.map(l=>({...l,id:nid(),x:l.x+12,y:l.y+12})); setLayers([...layers,...cp]); pickIds(new Set(cp.map(l=>l.id))); setSel(cp[cp.length-1].id); };
  const nudge = (dx,dy,rec) => { const ids=selSet(); if(!ids.size) return false; if(rec) pushHist(); setLayers(layers.map(l=>ids.has(l.id)?{...l,x:l.x+dx,y:l.y+dy}:l)); return true; };
  actRef.current = {removeSel,pasteLayers,nudge,selSet,pickIds,layers,saveCust,roster:roster||hist||vers||fo};
  useEffect(()=>{
    const onKey = (e) => {
      const a = actRef.current;
      if(!prevRef.current || prevRef.current.offsetParent===null || a.roster) return;
      const mod = e.ctrlKey||e.metaKey;
      if(mod && e.code==="KeyS"){ e.preventDefault(); a.saveCust(); return; }
      if(e.target.closest?.("input,textarea,select,[contenteditable=true]")) return;
      const picked = () => { const ids=a.selSet(); return a.layers.filter(l=>ids.has(l.id)); };
      if(mod && e.code==="KeyZ" && !e.shiftKey){
        e.preventDefault();
        if(!historyRef.current.length) return;
        const prev = historyRef.current[historyRef.current.length-1];
        historyRef.current = historyRef.current.slice(0,-1);
        setLayers(prev);
        toast("↩ 되돌리기");
      }
      else if(e.key==="Delete"||e.key==="Backspace"){ if(picked().length){ e.preventDefault(); a.removeSel(); } }
      else if(mod && e.code==="KeyC"){ if(picked().length){ clipRef.current=picked(); toast("복사했어요"); } }
      else if(mod && e.code==="KeyV"){ if(clipRef.current.length){ e.preventDefault(); a.pasteLayers(clipRef.current); } }
      else if(mod && e.code==="KeyA"){ e.preventDefault(); a.pickIds(new Set(a.layers.map(l=>l.id))); }
      else if(mod && e.code==="KeyD"){ if(picked().length){ e.preventDefault(); a.pasteLayers(picked()); } }
      else if(e.key.startsWith("Arrow")){
        const st = e.shiftKey?10:1;
        const [dx,dy] = {ArrowLeft:[-st,0],ArrowRight:[st,0],ArrowUp:[0,-st],ArrowDown:[0,st]}[e.key];
        if(a.nudge(dx,dy,!e.repeat)) e.preventDefault();
      }
    };
    window.addEventListener("keydown",onKey);
    return ()=>window.removeEventListener("keydown",onKey);
  },[]);

  const delLayer = id=>{ setLayers(p=>p.filter(l=>l.id!==id)); if(sel===id)setSel(null); };

  return (
    <div className="dt-root" style={{display:"flex",gap:16,height:"calc(100vh - 110px)"}}>
      <style>{`
        @media (max-width:1100px){
          .dt-root{display:grid!important;grid-template-columns:1fr 1fr;height:auto!important;align-items:start}
          .dt-center{grid-column:1/-1;order:-1;overflow:visible!important}
          .dt-left,.dt-right{width:auto!important;overflow:visible!important}
          .dt-root button{min-height:40px}
        }
        @media (max-width:640px){
          .dt-root{grid-template-columns:1fr}
          .dt-two{grid-template-columns:1fr!important}
          .dt-over{padding:12px!important}
        }
        .dt-scroll{overflow-x:auto}
      `}</style>
      {fo && (()=>{
        const card={background:"#ffffff",border:"1px solid #e5e7eb",borderRadius:14,padding:"16px 18px"};
        const inp={border:"1px solid #d9dde3",borderRadius:8,padding:"6px 8px",fontSize:13,color:"#111827",background:"#ffffff",width:"100%",boxSizing:"border-box",fontFamily:"inherit"};
        const upd=(i,k,v)=>setFo(f=>({...f,rows:f.rows.map((r,j)=>j===i?{...r,[k]:v}:r)}));
        const readImg=async file=>{
          if(!file||fo.busy) return;
          if(!getKey()){ setFo(f=>({...f,keyEdit:true,err:"오른쪽 위 톱니바퀴에서 API 키를 먼저 한 번 넣어 주세요."})); return; }
          setFo(f=>({...f,busy:true,err:""}));
          try{
            const out=await readRosterImage(await shrinkImage(file,2000));
            setFo(f=>f&&({...f,busy:false,...applyExtras({rows:[...f.rows,...out.rows.map(r=>({...r,size:r.size.replace(/\D/g,"")}))],skipped:[...f.skipped,...out.skipped]})}));
          }catch(e){ setFo(f=>f&&({...f,busy:false,err:explain(e)})); }
        };
        const bySize={}; fo.rows.forEach(r=>{ const k=r.size||"사이즈 없음"; bySize[k]=(bySize[k]||0)+(Number(r.qty)||0); });
        const total=Object.values(bySize).reduce((a,b)=>a+b,0);
        const warns=checkOrder(fo.rows,fo.skipped), bad=new Set(warns.map(w=>w.i));
        const marked=fo.rows.filter(r=>!/노마킹/.test(r.note||"")&&(r.eng||r.kor));
        const toRoster=()=>setRoster({text:marked.map(r=>[r.eng||r.kor,r.no].filter(Boolean).join(", ")).join("\n"),map:layers.filter(l=>l.type==="text").map(l=>l.id).slice(0,3),prev:[]});
        return (
          <div className="dt-over" style={{position:"fixed",inset:0,zIndex:250,background:"#f6f7f9",overflowY:"auto",padding:24}}
            onPaste={e=>{ const f=[...e.clipboardData.files].find(f=>f.type.startsWith("image/")); if(f){ e.preventDefault(); readImg(f); } }}>
            <div style={{maxWidth:1180,margin:"0 auto",display:"flex",flexDirection:"column",gap:16}}>
              <div style={{...card,display:"flex",alignItems:"center",gap:12,flexWrap:"wrap"}}>
                <div style={{flex:1,minWidth:240}}>
                  <div style={{fontSize:17,fontWeight:700,color:"#111827"}}>공장 주문서 만들기</div>
                  <div style={{fontSize:13,color:"#6b7280",marginTop:4}}>명단을 붙여넣으면 늘 쓰던 유니폼주문서 엑셀 양식에 채워서 내려받아요.</div>
                </div>
                <div style={{position:"relative"}}>
                  <button title="설정 (API 키)" aria-label="설정" style={D.pill} onClick={()=>setFo(f=>({...f,keyEdit:!f.keyEdit}))}>⚙ API 키 설정</button>
                  {fo.keyEdit && <form style={{position:"absolute",right:0,top:"calc(100% + 8px)",zIndex:5,width:340,background:"#ffffff",border:"1px solid #d9dde3",borderRadius:12,padding:14,boxShadow:"0 8px 24px rgba(0,0,0,.12)",display:"flex",flexDirection:"column",gap:8}}
                    onSubmit={e=>{e.preventDefault(); setKey(e.target.k.value); setFo(f=>({...f,keyEdit:false,err:""}));}}>
                    <div style={{display:"flex",alignItems:"center",fontSize:13,fontWeight:700,color:"#111827"}}><span style={{flex:1}}>Claude API 키</span>
                      <button type="button" aria-label="닫기" title="닫기" onClick={()=>setFo(f=>({...f,keyEdit:false}))} style={{border:"none",background:"transparent",fontSize:16,lineHeight:1,cursor:"pointer",color:"#6b7280",padding:"2px 6px"}}>✕</button></div>
                    <div style={{fontSize:12,color:"#6b7280"}}>{getKey()?"저장되어 있어요. 바꾸려면 새 키를 넣고, 지우려면 비운 채 저장하세요.":"명단 이미지를 읽을 때 써요. 이 컴퓨터의 이 브라우저에만 저장돼요."}</div>
                    <div style={{display:"flex",gap:6}}>
                      <input name="k" type="password" autoComplete="off" placeholder="sk-ant-…" style={inp} />
                      <button style={{...D.primary,whiteSpace:"nowrap"}}>저장</button>
                    </div>
                  </form>}
                </div>
                <button style={D.pill} onClick={()=>setFo(null)}>닫기</button>
                <button style={D.pill} onClick={foBox}>보관함</button>
                <button style={D.pill} disabled={!fo.rows.length} onClick={()=>foSave(false)}>저장</button>
                <button style={D.pill} disabled={!marked.length} title="표의 영문 이름(없으면 한글)으로 사람마다 등판 시안을 만들어요. 노마킹 줄은 빼요" onClick={toRoster}>이 명단으로 등판 시안</button>
                <button style={D.pill} disabled={!fo.rows.length} title="지금 열린 시안과 이 명단을 단체복 주문 현황에 올려요" onClick={()=>toOrder(fo.rows.map(r=>[r.kor,r.eng,r.size,Number(r.qty)>1?r.qty+"벌":"",r.note].filter(Boolean)),total)}>주문 등록</button>
                <button disabled={!fo.rows.length} onClick={foDownload}
                  style={{background:fo.rows.length?"#2563eb":"#cbd5e1",color:"#ffffff",border:"none",borderRadius:10,padding:"12px 20px",fontSize:14,fontWeight:700,cursor:"pointer"}}>엑셀 내려받기 →</button>
              </div>
              {fo.box && <div style={card}>
                <div style={{fontSize:14,fontWeight:700,color:"#111827",marginBottom:8}}>주문서 보관함 <span style={{fontSize:12,fontWeight:400,color:"#6b7280"}}>엑셀을 내려받으면 자동으로 저장돼요 · 최근 100개</span></div>
                {!fo.box.length && <div style={{fontSize:13,color:"#6b7280",padding:"12px 0"}}>아직 보관한 주문서가 없어요.</div>}
                {fo.box.map(e=>(
                  <div key={e.id} style={{display:"flex",alignItems:"center",gap:10,flexWrap:"wrap",padding:"8px 0",borderTop:"1px solid #eef0f3",fontSize:13,color:"#111827"}}>
                    <b style={{minWidth:150}}>{e.club||"거래처 없음"}</b>
                    <span>{e.code||"-"}</span>
                    <span>{e.rows.reduce((a,r)=>a+(Number(r.qty)||0),0)}벌</span>
                    <span style={{color:"#6b7280"}}>{e.sentAt?`${e.sentAt.slice(0,10)} 엑셀 내려받음`:`${e.savedAt.slice(0,10)} 저장`}</span>
                    {e.id===fo.id && <span style={{color:"#2563eb"}}>지금 열려 있음</span>}
                    <span style={{flex:1}} />
                    <button style={D.pill} onClick={()=>foLoad(e,false)}>불러오기</button>
                    <button style={D.pill} title="이 명단을 복사해서 새 주문서로 시작해요. 원래 기록은 그대로 남아요" onClick={()=>foLoad(e,true)}>추가 주문으로</button>
                    <button style={{...D.pill,color:"#b91c1c"}} onClick={()=>foDel(e)}>지우기</button>
                  </div>))}
              </div>}
              <div className="dt-two" style={{display:"grid",gridTemplateColumns:"minmax(260px,340px) 1fr",gap:16,alignItems:"start"}}>
                <div style={{...card,display:"flex",flexDirection:"column",gap:10}}>
                  <div style={{fontSize:14,fontWeight:700,color:"#111827"}}>1. 명단 붙여넣기</div>
                  <div style={{fontSize:12,color:"#6b7280"}}>사이즈별로 묶인 글도, 한 줄에 이름과 사이즈가 같이 있는 글도 읽어요.</div>
                  <textarea value={fo.text} onChange={e=>setFo(f=>({...f,text:e.target.value}))} placeholder={"110(3명)\nLEE JAE GYU\nOH KYEUNG MIN\n\n또는\n\n1 신종인 SHIN.J.I 110"}
                    style={{...inp,minHeight:260,resize:"vertical",padding:10}} />
                  <button style={{...D.primary,alignSelf:"flex-start"}} onClick={()=>setFo(f=>({...f,...applyExtras(parseOrderText(f.text))}))}>명단 읽기</button>
                  <div style={{borderTop:"1px solid #e5e7eb",paddingTop:10,display:"flex",flexDirection:"column",gap:8}}
                    onDragOver={e=>e.preventDefault()} onDrop={e=>{e.preventDefault(); readImg([...e.dataTransfer.files].find(f=>f.type.startsWith("image/")));}}>
                    <div style={{fontSize:14,fontWeight:700,color:"#111827"}}>또는 명단 이미지에서 읽기</div>
                    <div style={{fontSize:12,color:"#6b7280"}}>캡쳐한 그림을 이 창에서 Ctrl+V 로 붙여넣거나, 파일을 고르거나 끌어다 놓으세요. 여러 장이면 차례로 넣으면 표 아래에 이어 붙어요. 읽을 때마다 Claude API 요금이 조금 나가요.</div>
                    <div style={{display:"flex",gap:8,alignItems:"center",flexWrap:"wrap"}}>
                      <label style={{...D.primary,cursor:fo.busy?"wait":"pointer",opacity:fo.busy?.6:1}}>{fo.busy?"읽는 중… (30초쯤 걸려요)":"이미지 고르기"}
                        <input type="file" accept="image/*" hidden disabled={fo.busy} onChange={e=>{readImg(e.target.files[0]); e.target.value="";}} /></label>
                    </div>
                    {fo.err && <div style={{fontSize:12,color:"#b91c1c"}}>{fo.err}</div>}
                  </div>
                  {fo.skipped.length>0 && <div style={{fontSize:12,color:"#b45309",background:"#fffbeb",border:"1px solid #fde68a",borderRadius:8,padding:"8px 10px"}}>
                    <b>명단에 넣지 않은 줄</b> · 필요한 내용이면 표에 직접 적어 주세요
                    {fo.skipped.map((t,i)=><div key={i} style={{color:"#111827",marginTop:3}}>{t}</div>)}
                  </div>}
                  <div style={{fontSize:14,fontWeight:700,color:"#111827",marginTop:6}}>2. 주문서 위쪽 칸</div>
                  <label style={{fontSize:12,color:"#111827"}}>유니폼 제목<input style={inp} value={fo.code} placeholder="예: y14-9" onChange={e=>setFo(f=>({...f,code:e.target.value}))} /></label>
                  <label style={{fontSize:12,color:"#111827"}}>거래처 (파일 이름에만 들어가요)<input style={inp} value={fo.club} onChange={e=>setFo(f=>({...f,club:e.target.value}))} /></label>
                  <label style={{fontSize:12,color:"#111827"}}>납기일<input type="date" style={inp} value={fo.due} onChange={e=>setFo(f=>({...f,due:e.target.value}))} /></label>
                  <label style={{fontSize:12,color:"#111827",display:"flex",alignItems:"center",gap:6}}><input type="checkbox" checked={fo.urgent} onChange={e=>setFo(f=>({...f,urgent:e.target.checked,note1:e.target.checked?"긴급으로 요청드립니다.":"등판 내용 보내드리겠습니다.",note2:e.target.checked?"등판 내용 보내드리겠습니다.":"확인 후 작업 부탁드립니다."}))} />긴급 (납기일 칸에 "긴급"이라고 적혀요)</label>
                  <label style={{fontSize:12,color:"#111827"}}>비고 첫째 줄<input style={inp} value={fo.note1} onChange={e=>setFo(f=>({...f,note1:e.target.value}))} /></label>
                  <label style={{fontSize:12,color:"#111827"}}>비고 둘째 줄<input style={inp} value={fo.note2} onChange={e=>setFo(f=>({...f,note2:e.target.value}))} /></label>
                </div>
                <div style={card}>
                  <div style={{fontSize:14,fontWeight:700,color:"#111827",marginBottom:4}}>3. 확인하고 고치기 <span style={{fontSize:12,fontWeight:400,color:"#6b7280"}}>칸을 눌러서 바로 고칠 수 있어요</span></div>
                  <div style={{fontSize:13,color:"#111827",margin:"6px 0 10px"}}>
                    <b>총 {total}벌</b>{Object.keys(bySize).sort((a,b)=>Number(a)-Number(b)).map(k=><span key={k} style={{marginLeft:10,color:k==="사이즈 없음"?"#b91c1c":"#374151"}}>{k} · {bySize[k]}벌</span>)}
                  </div>
                  {fo.rows.length>50 && <div style={{fontSize:12,color:"#b91c1c",marginBottom:8}}>양식의 명단 칸은 50줄이라 51번째부터는 엑셀에 들어가지 않아요. 나눠서 만들어 주세요.</div>}
                  {fo.rows.length>0 && (warns.length
                    ? <div style={{fontSize:12,color:"#92400e",background:"#fffbeb",border:"1px solid #fde68a",borderRadius:8,padding:"8px 10px",marginBottom:10}}>
                        <b>보내기 전에 확인할 곳 {warns.length}군데</b> · 해당 줄은 노랗게 표시돼요
                        {warns.map((w,k)=><div key={k} style={{color:"#111827",marginTop:3}}>{w.i!=null?`${w.i+1}번 줄 · `:""}{w.msg}</div>)}
                      </div>
                    : <div style={{fontSize:12,color:"#166534",background:"#f0fdf4",border:"1px solid #bbf7d0",borderRadius:8,padding:"8px 10px",marginBottom:10}}>검사에서 걸린 곳이 없어요. 이름 철자는 원본과 한 번 더 대조해 주세요.</div>)}
                  {!fo.rows.length ? <div style={{fontSize:13,color:"#6b7280",padding:"30px 0",textAlign:"center"}}>왼쪽에 명단을 붙여넣고 [명단 읽기]를 누르면 여기에 표로 나와요.</div> : (
                    <div className="dt-scroll"><table style={{width:"100%",minWidth:560,borderCollapse:"collapse",fontSize:13}}>
                      <thead><tr>{["순번","성명","등이름","등번호","사이즈","수량","비고",""].map((h,i)=><th key={i} style={{textAlign:"left",padding:"6px 4px",borderBottom:"1px solid #e5e7eb",color:"#374151",fontWeight:600,fontSize:12}}>{h}</th>)}</tr></thead>
                      <tbody>{fo.rows.map((r,i)=>(
                        <tr key={i} style={bad.has(i)?{background:"#fef3c7"}:undefined}>
                          <td style={{padding:"3px 4px",color:"#6b7280",width:34}}>{i+1}</td>
                          <td style={{padding:3,width:"16%"}}><input style={inp} value={r.kor} onChange={e=>upd(i,"kor",e.target.value)} /></td>
                          <td style={{padding:3}}><input style={inp} value={r.eng} onChange={e=>upd(i,"eng",e.target.value)} /></td>
                          <td style={{padding:3,width:62}}><input style={inp} value={r.no||""} onChange={e=>upd(i,"no",e.target.value)} /></td>
                          <td style={{padding:3,width:66}}><input style={{...inp,borderColor:r.size?"#d9dde3":"#ef4444"}} value={r.size} onChange={e=>upd(i,"size",e.target.value)} /></td>
                          <td style={{padding:3,width:54}}><input style={inp} value={r.qty} onChange={e=>upd(i,"qty",e.target.value)} /></td>
                          <td style={{padding:3,width:"22%"}}><input style={inp} value={r.note} onChange={e=>upd(i,"note",e.target.value)} /></td>
                          <td style={{padding:3,width:30}}><button title="이 줄 지우기" style={{border:"none",background:"none",color:"#9ca3af",cursor:"pointer",fontSize:14}} onClick={()=>setFo(f=>({...f,rows:f.rows.filter((_,j)=>j!==i)}))}>✕</button></td>
                        </tr>
                      ))}</tbody>
                    </table></div>
                  )}
                  <button style={{...D.pill,marginTop:10}} onClick={()=>setFo(f=>({...f,rows:[...f.rows,{kor:"",eng:"",size:"",qty:1,note:""}]}))}>+ 한 줄 추가</button>
                  {fo.rows.length>0 && <button style={{...D.pill,marginTop:10,marginLeft:8}} onClick={()=>window.confirm("표를 모두 비울까요?")&&setFo(f=>({...f,rows:[],skipped:[],id:undefined,sentAt:""}))}>표 비우기</button>}
                  <div style={{fontSize:12,color:"#6b7280",marginTop:10}}>영문 이름이 있으면 성명 칸에 한글, 등이름 칸에 영문이 들어가요. 이름이 하나뿐이면 등이름 칸에 들어가요. 비고는 엑셀 맨 오른쪽 비고 칸에 들어가요.</div>
                </div>
              </div>
            </div>
          </div>
        );
      })()}
      {vers && (
        <Modal title="수정 기록" onClose={()=>setVers(null)}>
          <div style={{fontSize:12,color:"#6b7280",marginBottom:10}}>저장할 때마다 바로 전 모양을 남겨요 (최근 5개까지). 되돌린 뒤 저장을 눌러야 반영돼요.</div>
          {vers.length===0 && <div style={{fontSize:13,color:"#111827",padding:"20px 0"}}>아직 남은 기록이 없어요. 이 시안을 고쳐서 다시 저장하면 그때부터 쌓여요.</div>}
          {vers.map(v=>(
            <div key={v.slot} style={{display:"flex",alignItems:"center",gap:8,padding:"9px 0",borderBottom:"1px solid #f1f5f9"}}>
              <span style={{flex:1,fontSize:13,color:"#111827"}}>{v.savedAt} 에 저장한 모양 · 글자와 로고 {v.layerCount}개</span>
              <button style={D.pillB} onClick={()=>restoreVer(v)}>이 모양으로 되돌리기</button>
            </div>
          ))}
        </Modal>
      )}
      {hist && (
        <div className="dt-over" style={{position:"fixed",inset:0,zIndex:250,background:"#f6f7f9",overflowY:"auto",padding:24}}>
          <div style={{maxWidth:1180,margin:"0 auto",display:"flex",flexDirection:"column",gap:16}}>
            <div style={{display:"flex",alignItems:"center",gap:12,flexWrap:"wrap"}}>
              <div style={{flex:1,minWidth:200}}>
                <div style={{fontSize:17,fontWeight:700,color:"#111827"}}>작업 내역</div>
                <div style={{fontSize:12,color:"#6b7280"}}>가장 최근에 저장한 시안이 맨 위에 있어요 · 전체 {saves.length}개 · 그림을 누르면 바로 열려요</div>
              </div>
              <input autoFocus style={{...D.cInput,flex:"0 1 280px"}} placeholder="거래처·유니폼 이름으로 찾기" value={hist.q} onChange={e=>setHist(h=>({...h,q:e.target.value,n:24}))} />
              <button style={D.pill} title="시안·목업·글꼴·주문·재고 전부를 파일 하나로 내려받아요" onClick={async e=>{ const b=e.currentTarget; b.disabled=true; b.textContent="백업 만드는 중…";
                try{ toast(`백업 완료 · ${await backupAll()}개 항목을 내려받았어요`); }catch(err){ toast("백업 실패: "+(err.message||err),false); }
                b.disabled=false; b.textContent="전체 백업"; }}>전체 백업</button>
              <label style={D.pill} title="백업 파일에는 있는데 지금은 지워진 자료만 되살려요">지워진 것 되살리기
                <input type="file" accept=".json,application/json" style={{display:"none"}} onChange={async e=>{ const f=e.target.files[0]; e.target.value=""; if(!f) return;
                  try{ const n=await restoreMissing(f); if(n) toast(`${n}개를 되살렸어요. 새로고침하면 보여요`); }catch(err){ toast("되살리기 실패: "+(err.message||err),false); } }} />
              </label>
              <button style={D.pill} onClick={()=>setHist(null)}>닫기</button>
            </div>
            <div style={{display:"grid",gridTemplateColumns:"repeat(auto-fill,minmax(240px,1fr))",gap:14}}>
              {histList.map((m,i)=>(
                <div key={m.key} onClick={()=>{ loadCust(m.key); setOpenClub(m.club||m.custName); setHist(null); }}
                  style={{background:"#ffffff",border:"1px solid #e5e7eb",borderRadius:14,overflow:"hidden",cursor:"pointer",display:"flex",flexDirection:"column"}}>
                  <div style={{position:"relative",aspectRatio:"720 / 450",background:"#f3f4f6"}}>
                    {thumbs[m.key] && <img src={thumbs[m.key]} alt="" style={{width:"100%",height:"100%",display:"block"}} />}
                    {i===0 && !hist.q && <span style={{position:"absolute",top:8,left:8,background:"#2563eb",color:"#ffffff",fontSize:11,fontWeight:700,borderRadius:999,padding:"3px 9px"}}>가장 최근</span>}
                  </div>
                  <div style={{padding:"10px 12px",display:"flex",flexDirection:"column",gap:3}}>
                    <div style={{fontSize:14,fontWeight:700,color:"#111827",overflow:"hidden",textOverflow:"ellipsis",whiteSpace:"nowrap"}}>{m.club||m.custName}</div>
                    <div style={{fontSize:12,color:"#374151"}}>{[m.lines,m.uniform].filter(Boolean).join(" · ")||"표시 없음"}</div>
                    <div style={{fontSize:11,color:"#9ca3af",overflow:"hidden",textOverflow:"ellipsis",whiteSpace:"nowrap"}} title={m.custName}>{m.custName}</div>
                    <div style={{display:"flex",alignItems:"center",gap:6,marginTop:4}}>
                      <span style={{flex:1,fontSize:11,color:"#6b7280"}}>{m.savedAt}</span>
                      <button style={{...D.pill,padding:"4px 10px",fontSize:12}} onClick={e=>{ e.stopPropagation(); setHist(null); dupCust(m.key); }}>복제</button>
                      <button style={{...D.pillB,padding:"4px 10px",fontSize:12}} title="이 시안 그대로 새 명단만 넣어서 만들어요" onClick={e=>{ e.stopPropagation(); reorder(m); }}>추가 주문</button>
                    </div>
                  </div>
                </div>
              ))}
            </div>
            {histList.length===0 && <div style={{textAlign:"center",color:"#6b7280",fontSize:13,padding:40}}>찾는 시안이 없어요</div>}
            {histList.length===hist.n && <button style={{...D.pill,alignSelf:"center",padding:"9px 24px"}} onClick={()=>setHist(h=>({...h,n:h.n+24}))}>더 보기</button>}
          </div>
        </div>
      )}
      {roster && (()=>{
        const tl=layers.filter(l=>l.type==="text"), rows=rosterRows(roster.text), cols=Math.min(3,Math.max(1,...rows.map(r=>r.length)));
        const card={background:"#ffffff",border:"1px solid #e5e7eb",borderRadius:14,padding:"16px 18px"};
        const pill={border:"1px solid #d9dde3",borderRadius:999,padding:"6px 14px",fontSize:12,background:"#ffffff",cursor:"pointer",color:"#111827"};
        return (
          <div className="dt-over" style={{position:"fixed",inset:0,zIndex:250,background:"#f6f7f9",overflowY:"auto",padding:24}}>
            <div style={{maxWidth:1180,margin:"0 auto",display:"flex",flexDirection:"column",gap:16}}>
              <div style={{...card,display:"flex",alignItems:"center",gap:12,flexWrap:"wrap"}}>
                <div style={{flex:1,minWidth:240}}>
                  <div style={{fontSize:17,fontWeight:700,color:"#111827"}}>명단으로 한 번에 만들기</div>
                  <div style={{fontSize:13,color:"#6b7280",marginTop:4}}>지금 열려 있는 시안{custName?` "${custName}"`:""}의 글자만 바꿔서 사람 수만큼 만들어요.</div>
                </div>
                <button style={pill} onClick={()=>workSheet(rows)}>작업지시서</button>
                <button style={pill} onClick={()=>toOrder(rows)}>주문 등록</button>
                <button style={pill} onClick={()=>setRoster(null)}>닫기</button>
                <button disabled={!rows.length||!tl.length} onClick={()=>rosterDownload(rows)}
                  style={{background:rows.length&&tl.length?"#2563eb":"#cbd5e1",color:"#ffffff",border:"none",borderRadius:10,padding:"12px 20px",fontSize:14,fontWeight:700,cursor:"pointer"}}>
                  {rows.length}장 모두 내려받기 →</button>
              </div>
              <div style={{display:"grid",gridTemplateColumns:"repeat(auto-fit,minmax(170px,1fr))",gap:12}}>
                {[["명단",rows.length,"명","#111827","붙여넣은 줄 수"],["바꿀 글자",roster.map.filter(Boolean).length,"칸","#ea580c","한 줄에서 바뀌는 글자 수"],["만들 시안",tl.length?rows.length:0,"장","#16a34a","사람마다 그림 한 장"]].map(([t,n,u,c,d])=>(
                  <div key={t} style={card}>
                    <div style={{fontSize:13,fontWeight:600,color:"#111827"}}>{t}</div>
                    <div style={{fontSize:30,fontWeight:800,color:c,lineHeight:1.3}}>{n}<span style={{fontSize:12,fontWeight:600,marginLeft:3}}>{u}</span></div>
                    <div style={{fontSize:12,color:"#6b7280"}}>{d}</div>
                  </div>
                ))}
              </div>
              {!tl.length ? (
                <div style={{...card,fontSize:14,color:"#111827"}}>이 시안에는 바꿀 수 있는 글자가 없어요. 닫고 왼쪽의 [등판 1줄] 또는 [등판 2줄]로 이름 글자를 넣은 뒤 다시 열어 주세요.</div>
              ) : (
                <div className="dt-two" style={{display:"grid",gridTemplateColumns:"minmax(260px,340px) 1fr",gap:16,alignItems:"start"}}>
                  <div style={{...card,display:"flex",flexDirection:"column",gap:10}}>
                    <div style={{fontSize:14,fontWeight:700,color:"#111827"}}>명단 붙여넣기</div>
                    <div style={{fontSize:12,color:"#6b7280"}}>한 줄에 한 명. 두 줄짜리 등판은 쉼표나 탭으로 나눠 주세요. 예: 홍길동, HONG GIL DONG</div>
                    <button style={{...D.pillB,alignSelf:"flex-start"}} onClick={()=>setRoster(r=>({...r,text:r.text.split("\n").map(line=>{ const c=line.split(/\t|,|\//).map(x=>x.trim()).filter(Boolean); return c.length===1&&/[가-힣]/.test(c[0]) ? `${c[0]}, ${romanize(c[0])}` : line; }).join("\n")}))}>한글 이름 옆에 영문 이름 채우기</button>
                    <textarea value={roster.text} onChange={e=>setRoster(r=>({...r,text:e.target.value}))} placeholder={"홍길동, HONG GIL DONG\n김영호, KIM YOUNG HO"}
                      style={{minHeight:260,border:"1px solid #d9dde3",borderRadius:10,padding:10,fontSize:13,fontFamily:"inherit",resize:"vertical",color:"#111827",background:"#ffffff"}} />
                    {Array.from({length:cols},(_,i)=>(
                      <label key={i} style={{display:"flex",alignItems:"center",gap:8,fontSize:12,color:"#111827"}}>
                        <span style={{flexShrink:0,width:64}}>{i+1}번째 칸 →</span>
                        <select value={roster.map[i]||""} onChange={e=>setRoster(r=>{const map=[...r.map]; map[i]=e.target.value?Number(e.target.value)||e.target.value:""; return {...r,map};})}
                          style={{flex:1,minWidth:0,border:"1px solid #d9dde3",borderRadius:999,padding:"6px 10px",fontSize:12,background:"#ffffff",color:"#111827"}}>
                          <option value="">바꾸지 않음</option>
                          {tl.map(l=><option key={l.id} value={l.id}>{l.text}</option>)}
                        </select>
                      </label>
                    ))}
                  </div>
                  <div style={card}>
                    <div style={{fontSize:14,fontWeight:700,color:"#111827",marginBottom:12}}>미리보기 <span style={{fontSize:12,fontWeight:400,color:"#6b7280"}}>명단을 고치면 바로 다시 그려요</span></div>
                    {!rows.length && <div style={{fontSize:13,color:"#6b7280",padding:"30px 0",textAlign:"center"}}>왼쪽에 명단을 붙여넣으면 여기에 한 장씩 나와요.</div>}
                    <div style={{display:"grid",gridTemplateColumns:"repeat(auto-fill,minmax(230px,1fr))",gap:14}}>
                      {roster.prev.map((p,i)=>(
                        <div key={i}>
                          <img src={p.url} alt="" style={{width:"100%",borderRadius:10,border:"1px solid #e5e7eb",display:"block"}} />
                          <div style={{display:"flex",alignItems:"center",gap:6,marginTop:6}}>
                            <span style={{flex:1,fontSize:13,fontWeight:600,color:"#111827",overflow:"hidden",textOverflow:"ellipsis",whiteSpace:"nowrap"}}>{p.row.join(" · ")}</span>
                            <button style={{...pill,padding:"4px 10px",color:"#2563eb",borderColor:"#bfdbfe",background:"#eff6ff"}} onClick={()=>rosterDownload([p.row])}>내려받기</button>
                          </div>
                        </div>
                      ))}
                    </div>
                  </div>
                </div>
              )}
            </div>
          </div>
        );
      })()}
      {/* LEFT */}
      <div className="dt-left" style={D.left}>
        <Sec title="1. 유니폼 고르기">
  {/* 다중 파일 드래그&드롭 존 */}
  <div
    onDragOver={e=>{e.preventDefault();if(!upProg)setLibDrag(true);}}
    onDragLeave={()=>setLibDrag(false)}
    onDrop={e=>{e.preventDefault();setLibDrag(false);if(!upProg)addToLib(e.dataTransfer.files);}}
    onClick={()=>{ if(!upProg) libRef.current.click(); }}
    style={{
      border:`2px dashed ${upProg?"#3b82f6":libDrag?"#2563eb":"#d9dde3"}`,
      borderRadius:8, padding:"12px 8px", textAlign:"center",
      cursor:upProg?"default":"pointer",
      background:upProg?"rgba(59,130,246,0.06)":libDrag?"rgba(59,130,246,0.08)":"#f3f4f6",
      transition:"all 0.15s", marginBottom:8,
    }}>
    {upProg ? (
      /* ── 업로드 진행 중 표시 ── */
      <div style={{padding:"4px 0"}}>
        <div style={{fontSize:14,marginBottom:6}}>☁️</div>
        <div style={{fontSize:11,color:"#2563eb",fontWeight:600,marginBottom:4,
          overflow:"hidden",textOverflow:"ellipsis",whiteSpace:"nowrap",maxWidth:"100%"}}>
          {upProg.name}
        </div>
        {/* 로딩바 */}
        <div style={{background:"#ffffff",borderRadius:99,height:6,overflow:"hidden",marginBottom:4}}>
          <div style={{
            height:"100%", borderRadius:99,
            background:"#3b82f6",
            width:`${Math.round((upProg.current/upProg.total)*100)}%`,
            transition:"width 0.3s ease",
            boxShadow:"0 0 6px rgba(15,23,42,0.10)",
          }}/>
        </div>
        <div style={{fontSize:10,color:"#6b7280"}}>
          {upProg.current} / {upProg.total}개 업로드 중...
        </div>
      </div>
    ) : (
      <>
        <div style={{fontSize:20,marginBottom:4}}>🖼</div>
        <div style={{fontSize:11,color:libDrag?"#2563eb":"#6b7280",lineHeight:1.4}}>
          이미지를 드래그하거나<br/>클릭해서 등록
        </div>
        <div style={{fontSize:10,color:"#64748b",marginTop:3}}>여러 파일 동시 등록 가능</div>
      </>
    )}
  </div>
  <input type="file" accept="image/*" multiple ref={libRef} style={{display:"none"}}
    onChange={e=>addToLib(e.target.files)} />

  {/* 등록된 이미지 드롭다운 선택 */}
  {mockupLib.length>0 && <>
    <select
      value={selLib}
      onChange={e=>selectFromLib(e.target.value)}
      style={{
        width:"100%", background:"#ffffff", border:"1px solid #d9dde3",
        borderRadius:7, color:"#111827", fontSize:12, padding:"6px 8px",
        marginBottom:6, outline:"none", cursor:"pointer",
      }}>
      <option value="">— 이미지 선택 ({mockupLib.length}개) —</option>
      {mockupLib.map(x=>(
        <option key={x.name} value={x.name}>{x.name}</option>
      ))}
    </select>

    {/* 현재 선택된 이미지 미리보기 + 삭제 */}
    {selLib && (()=>{
      const item=mockupLib.find(x=>x.name===selLib);
      return item ? (
        <div style={{position:"relative",marginBottom:6}}>
          <img src={item.url||item.src} style={{width:"100%",borderRadius:6,display:"block"}} alt=""/>
        </div>
      ) : null;
    })()}

    {/* 등록된 이미지 썸네일 목록 */}
    <div style={{display:"flex",flexWrap:"wrap",gap:4,maxHeight:250,overflowY:"auto"}}>
      {mockupLib.map(x=>(
        <div key={x.name} title={x.name}
          onClick={()=>selectFromLib(x.name)}
          style={{
            width:62,height:39,borderRadius:5,overflow:"hidden",cursor:"pointer",flexShrink:0,
            border:`2px solid ${selLib===x.name?"#3b82f6":"#ffffff"}`,
            transition:"border-color 0.15s",
          }}>
          <img src={x.url||x.src} style={{width:"100%",height:"100%",objectFit:"cover"}} alt={x.name}/>
        </div>
      ))}
    </div>
  </>}
</Sec>
        <Sec title="2. 등판 글자 넣기">
          <div style={{fontSize:12,color:"#6b7280",marginBottom:8}}>등판 자리에 바로 놓여요</div>
          <div style={{display:"flex",flexWrap:"wrap",gap:6}}>
            <button style={D.pillB} onClick={addBackPanel1}>이름 1줄</button>
            <button style={D.pillB} onClick={addBackPanel2}>이름 2줄</button>
            <button style={D.pillB} onClick={addSponBack}>스폰 등판</button>
          </div>
          <div style={{fontSize:12,color:"#6b7280",margin:"12px 0 8px"}}>글자 하나씩 추가</div>
          <div style={{display:"flex",flexWrap:"wrap",gap:6}}>
            {["동호회명","한글명","영문명","번호","기타"].map(t=>(
              <button key={t} style={D.pill} onClick={()=>addText(t)}>{t}</button>
            ))}
          </div>
        </Sec>
        <Sec title="3. 로고 넣기">
          <input type="file" accept="image/*" ref={lgRef} style={{display:"none"}} onChange={e=>addLogo(e.target.files[0])} />
          <button style={{...D.pill,width:"100%"}} onClick={()=>lgRef.current.click()}>로고 파일 고르기</button>
          <div style={{fontSize:12,color:"#6b7280",margin:"10px 0 6px"}}>{allLogos?"보관함 전체":`${curClub} 로고`} · {shownLogos.length}개</div>
          {shownLogos.length===0 && <div style={{fontSize:12,color:"#9ca3af"}}>로고를 올리면 거래처별로 여기에 남아요</div>}
          <div style={{display:"flex",flexWrap:"wrap",gap:6}}>
            {shownLogos.map(g=>(
              <div key={g.id} title={`${g.club} · ${g.name}`} onClick={()=>logoImgs[g.id]&&placeLogo(logoImgs[g.id])}
                style={{position:"relative",width:54,height:54,borderRadius:8,background:"#9ca3af",cursor:"pointer",overflow:"hidden"}}>
                {logoImgs[g.id] && <img src={logoImgs[g.id]} alt={g.name} style={{width:"100%",height:"100%",objectFit:"contain"}} />}
                <span onClick={e=>{e.stopPropagation();delLogo(g);}} title="보관함에서 지우기" style={{position:"absolute",top:0,right:0,width:16,height:16,lineHeight:"16px",textAlign:"center",fontSize:11,background:"rgba(17,24,39,0.6)",color:"#ffffff",borderBottomLeftRadius:6}}>×</span>
              </div>
            ))}
          </div>
          {logos.length>logos.filter(g=>g.club===curClub).length && <button style={{...D.pill,width:"100%",marginTop:8,fontSize:12,color:"#6b7280"}} onClick={()=>setAllLogos(v=>!v)}>{allLogos?"이 거래처 것만 보기":"다른 거래처 로고도 보기"}</button>}
          <a href="https://www.remove.bg" target="_blank" rel="noreferrer" style={{...D.pill,display:"block",textAlign:"center",textDecoration:"none",marginTop:6,color:"#6b7280",fontSize:12}}>로고 배경 지우기 (remove.bg)</a>
        </Sec>
        {(()=>{
          const builtinNames = new Set(BUILTIN_FONTS.map(f=>f.name));
          const customFonts  = fonts.filter(f=>!builtinNames.has(f.name));
          const removeFont   = async(fname) => {
            const item = fonts.find(x=>x.name===fname);
            // Firebase Storage 삭제
            if(item?.url?.startsWith("https://")){
              try{
                const sRef=ref(storage,decodeURIComponent(item.url.split("/o/")[1]?.split("?")[0]||""));
                await deleteObject(sRef);
              }catch{}
            }
            // IndexedDB 캐시 삭제
            try{ await idbDel("font:"+fname); }catch{}
            if(item?.chunks) await fileDel("ds:fontfile:"+fname, item.chunks);
            setFonts(p=>p.filter(x=>x.name!==fname));
          };
          return (
            <Sec title="글꼴 추가">
              <input type="file" accept=".ttf,.otf,.woff,.woff2" ref={fnRef} style={{display:"none"}} multiple onChange={e=>loadFonts(e.target.files)} />
              <SBtn full onClick={()=>fnRef.current.click()} disabled={!!fontProg}>
                {fontProg ? `⏳ 폰트 등록 중... (${fontProg.current}/${fontProg.total})` : "📂 폰트 불러오기"}
              </SBtn>
              {/* 폰트 업로드 로딩바 */}
              {fontProg&&(
                <div style={{marginTop:6,background:"#f3f4f6",borderRadius:7,padding:"8px 10px",border:"1px solid #dbeafe"}}>
                  <div style={{fontSize:10,color:"#1d4ed8",marginBottom:4,overflow:"hidden",textOverflow:"ellipsis",whiteSpace:"nowrap"}}>
                    📝 {fontProg.name}
                  </div>
                  <div style={{background:"#ffffff",borderRadius:4,height:6,overflow:"hidden"}}>
                    <div style={{
                      height:"100%",borderRadius:4,transition:"width 0.3s ease",
                      width:`${fontProg.pct||0}%`,
                      background:"#3b82f6",
                      boxShadow:"0 0 6px #3b82f6aa"
                    }}/>
                  </div>
                  <div style={{display:"flex",justifyContent:"space-between",marginTop:3}}>
                    <span style={{fontSize:9,color:"#9ca3af"}}>{fontProg.current}/{fontProg.total}개 처리 중</span>
                    <span style={{fontSize:9,color:"#3b82f6"}}>{fontProg.pct||0}%</span>
                  </div>
                </div>
              )}
              {customFonts.length>0&&(
                <div style={{marginTop:6,display:"flex",flexDirection:"column",gap:3}}>
                  <div style={{fontSize:10,color:"#6b7280",marginBottom:2}}>등록된 폰트 ({customFonts.length}개)</div>
                  {customFonts.map(f=>(
                    <div key={f.name} style={{display:"flex",alignItems:"center",justifyContent:"space-between",
                      background:"#ffffff",borderRadius:6,padding:"4px 8px",border:"1px solid #d9dde3"}}>
                      <span style={{fontSize:11,color:"#4b5563",overflow:"hidden",textOverflow:"ellipsis",
                        whiteSpace:"nowrap",maxWidth:"80%",fontFamily:f.value||f.name}}>
                        {f.url?"☁️ ":"💾 "}{f.name}
                      </span>
                      <button onClick={()=>removeFont(f.name)}
                        style={{background:"#fee2e2",border:"none",color:"#111827",borderRadius:4,
                          width:18,height:18,cursor:"pointer",fontSize:10,flexShrink:0,lineHeight:1}}>✕</button>
                    </div>
                  ))}
                </div>
              )}
            </Sec>
          );
        })()}
      </div>

      {/* CENTER */}
      <div ref={centerRef} className="dt-center" style={{flex:1,minWidth:0,display:"flex",flexDirection:"column",alignItems:"center",overflowY:"auto"}}>
        <div style={{display:"flex",gap:8,marginBottom:12,flexWrap:"wrap",alignItems:"center",width:PW*zoom,boxSizing:"border-box",background:"#ffffff",border:"1px solid #e5e7eb",borderRadius:14,padding:"10px 12px"}}>
          <input style={D.cInput} placeholder="거래처 이름을 적고 저장" value={custName} onChange={e=>setCN(e.target.value)} />
          <button style={D.primary} onClick={saveCust}>저장</button>
          <button style={D.pillB} onClick={()=>setHist({q:"",n:24})}>작업 내역</button>
          <button style={D.pill} onClick={download}>내려받기</button>
          <button style={D.pill} onClick={copy}>복사</button>
          <button style={D.pillB} onClick={()=>setRoster({text:"",map:layers.filter(l=>l.type==="text").map(l=>l.id).slice(0,3),prev:[]})}>명단으로 만들기</button>
          <button style={{...D.pillB,opacity:reading?.6:1}} disabled={reading} title="그림으로 들어 있는 이름·동호회명을 Claude 가 읽어서 고칠 수 있는 글자로 바꿔요. 로고는 그대로 둬요 (API 요금이 조금 나가요)" onClick={imgsToText}>{reading?"그림 읽는 중…":"그림 글자 읽기"}</button>
          <button style={D.pill} title="등판 글자·로고를 옷 가운데에 맞추고, 맨 윗줄을 등판 시작 높이에 맞춰요 (줄 간격은 그대로)" onClick={()=>centerBack(true)}>등판 자리 맞춤</button>
          <button style={D.pill} title="지금 시안의 등판 시작 높이를 1줄·2줄·스폰등판 중 해당하는 종류의 기준으로 기억해요" onClick={rememberTop}>이 높이를 기준으로 기억</button>
          <button style={D.pill} onClick={openVers}>수정 기록</button>
          <button style={D.pill} onClick={confirmSheet}>고객 확인용</button>
          <button style={D.pill} onClick={()=>workSheet()}>작업지시서</button>
          <button style={D.pill} onClick={()=>toOrder()}>주문 등록</button>
          <button style={D.pillB} onClick={openFo}>공장 주문서</button>
          <input style={{...D.cInput,flex:"1 1 100%"}} placeholder="메모 · 고객이 요청한 내용이나 고친 점을 적어 두면 시안과 함께 저장돼요" value={memo} onChange={e=>setMemo(e.target.value)} />
        </div>
        <div style={{position:"relative",width:PW*zoom,height:PH*zoom,flexShrink:0}}>
        <div ref={prevRef} style={{...D.preview,transform:`scale(${zoom})`,transformOrigin:"top left",...(drag?{border:"2px dashed #3b82f6"}:{})}} onClick={()=>{ if(skipClick.current){ skipClick.current=false; return; } setSel(null);setSelIds(new Set());selIdsRef.current=new Set(); }}
          onPointerDown={e=>{ const rect=prevRef.current.getBoundingClientRect(), s=rect.width/prevRef.current.offsetWidth; dragRef.current={marq:true,sx:(e.clientX-rect.left)/s,sy:(e.clientY-rect.top)/s}; }}
          onDragOver={e=>{e.preventDefault();setDrag(true);}} onDragLeave={()=>setDrag(false)}
          onDrop={e=>{e.preventDefault();setDrag(false);const f=e.dataTransfer.files[0];if(f?.type.startsWith("image/")){shrinkImage(f,1600).then(setMockup).catch(()=>toast("이미지를 불러오지 못했습니다",false));}}}>
          {mockup ? <img src={mockup} style={{width:"100%",height:"100%",objectFit:"cover",userSelect:"none",pointerEvents:"none"}} alt="" draggable={false} /> : <div style={D.drop}>🖼 목업 이미지를 드래그하거나 좌측에서 등록</div>}
          {layers.map(l=>l.type==="text"
            ? <TextLayerEl key={l.id} layer={l} editing={editTxt===l.id} onEdit={()=>setEditTxt(l.id)} onDone={v=>{ if(v.trim()&&v!==l.text){ pushHist(); upd(l.id,{text:v}); } setEditTxt(null); }} sel={selIds.has(l.id)||sel===l.id} onMD={e=>onLayerMD(e,l.id)} onClick={e=>{e.stopPropagation();setRTab("props");}} />
            : <LogoLayerEl key={l.id} layer={l} sel={selIds.has(l.id)||sel===l.id} onMD={e=>onLayerMD(e,l.id)} onRMD={e=>onLayerMD(e,l.id,"resize")} onClick={e=>{e.stopPropagation();setRTab("props");}} />
          )}
          {gbox && <>
            <div style={{position:"absolute",left:gbox.x-4,top:gbox.y-4,width:gbox.w+8,height:gbox.h+8,border:"1px dashed #2563eb",boxSizing:"border-box",pointerEvents:"none"}} />
            {[["t",gbox.y-4],["b",gbox.y+gbox.h+4]].map(([edge,y])=>
              <div key={edge} title="끌어서 묶음을 같이 키우거나 줄여요" onPointerDown={e=>startGroupScale(e,edge)}
                style={{position:"absolute",left:gbox.x+gbox.w/2-7,top:y-7,width:14,height:14,borderRadius:7,background:"#ffffff",border:"2px solid #2563eb",boxSizing:"border-box",cursor:"ns-resize",touchAction:"none",zIndex:5}} />)}
          </>}
          {marq && <div style={{position:"absolute",left:marq.x,top:marq.y,width:marq.w,height:marq.h,border:"1px dashed #2563eb",background:"rgba(37,99,235,.08)",pointerEvents:"none"}} />}
          {guides.v!==null && <div style={{position:"absolute",left:guides.v,top:0,width:1,height:"100%",background:"#ec4899",pointerEvents:"none"}} />}
          {guides.h!==null && <div style={{position:"absolute",top:guides.h,left:0,height:1,width:"100%",background:"#ec4899",pointerEvents:"none"}} />}
        </div>
        {selL && selIds.size<=1 && !moving && !editTxt && (()=>{
          const isT = selL.type==="text";
          const cx = Math.min(Math.max((isT?selL.x:selL.x+(selL.width||0)/2)*zoom,150),PW*zoom-150);
          const up = selL.y*zoom-48;
          const top = up>=0 ? up : (selL.y+(isT?selL.fontSize*1.3:selL.height||0))*zoom+12;
          const tb = {border:"none",background:"transparent",borderRadius:6,padding:"4px 8px",fontSize:13,cursor:"pointer",color:"#111827",fontFamily:"inherit"};
          return <div onPointerDown={e=>e.stopPropagation()} style={{position:"absolute",left:cx,top,transform:"translateX(-50%)",display:"flex",alignItems:"center",gap:2,background:"#ffffff",border:"1px solid #e5e7eb",borderRadius:10,boxShadow:"0 4px 14px rgba(0,0,0,0.12)",padding:"4px 6px",whiteSpace:"nowrap",zIndex:5}}>
            {isT ? <>
              <select value={selL.fontFamily} onChange={e=>upd(sel,{fontFamily:e.target.value})} style={{width:110,fontSize:12,border:"1px solid #d9dde3",borderRadius:6,padding:"4px",color:"#111827",background:"#ffffff"}}>
                {fonts.map(f=><option key={f.name} value={f.value}>{f.name}</option>)}
              </select>
              <button style={tb} title="글자 작게" onClick={()=>upd(sel,{fontSize:Math.max(8,selL.fontSize-2)})}>−</button>
              <span style={{fontSize:12,color:"#6b7280",minWidth:20,textAlign:"center"}}>{selL.fontSize}</span>
              <button style={tb} title="글자 크게" onClick={()=>upd(sel,{fontSize:selL.fontSize+2})}>+</button>
              <input type="color" title="글자 색" value={/^#[0-9a-f]{6}$/i.test(selL.color)?selL.color:"#ffffff"} onChange={e=>upd(sel,{color:e.target.value})} style={{width:26,height:26,padding:0,border:"none",background:"none",cursor:"pointer"}} />
              {recColors.slice(0,3).map(c=><span key={c} title="이 유니폼에 잘 보이는 색" onClick={()=>upd(sel,{color:c})} style={{width:16,height:16,borderRadius:"50%",background:c,border:"1px solid #d9dde3",cursor:"pointer",margin:"0 1px"}} />)}
            </> : <>
              <button style={tb} title="작게" onClick={()=>upd(sel,{width:selL.width*0.9,height:selL.height*0.9})}>−</button>
              <span style={{fontSize:12,color:"#6b7280"}}>크기</span>
              <button style={tb} title="크게" onClick={()=>upd(sel,{width:selL.width*1.1,height:selL.height*1.1})}>+</button>
              <button style={{...tb,color:"#1d4ed8",fontWeight:600}} title="이 그림을 지우고 같은 자리에 고칠 수 있는 글자를 놓아요" onClick={()=>imgToText(selL)}>글자로 바꾸기</button>
            </>}
            <button style={tb} onClick={()=>pasteLayers([selL])}>복제</button>
            <button style={{...tb,color:"#dc2626"}} onClick={removeSel}>삭제</button>
          </div>;
        })()}
        </div>
        <div style={{fontSize:12,color:"#6b7280",marginTop:10,maxWidth:PW*zoom,textAlign:"center",lineHeight:1.6}}>더블클릭하면 글자를 바로 고쳐요 · 빈 곳을 끌거나 Shift+클릭으로 여러 개를 골라 한꺼번에 옮겨요(Ctrl+A 전체) · 끌면 분홍 선에 맞춰 붙어요 · 방향키로 한 칸씩(Shift는 열 칸) · Ctrl+C·V 복사, Ctrl+D 복제, Delete 지우기, Ctrl+Z 되돌리기, Ctrl+S 저장</div>
      </div>

      {/* RIGHT */}
      <div className="dt-right" style={D.right}>
        <div style={D.rTabs}>
          {[["props","속성"],["layers","레이어"],["clubs","거래처"],["saves","저장"]].map(([k,l])=>(
            <div key={k} style={{...D.rTab,...(rTab===k?D.rTabA:{})}} onClick={()=>setRTab(k)}>{l}</div>
          ))}
        </div>
        <div style={{overflowY:"auto",flex:1,padding:10}}>
          {rTab==="props" && selL?.type==="text" && (
            <div style={{display:"flex",flexDirection:"column",gap:10}}>
              <FRow label="텍스트"><input style={SI.inp} value={selL.text} onChange={e=>upd(sel,{text:e.target.value})} /></FRow>
              {/[가-힣]/.test(selL.text) && <button style={{...D.pill,fontSize:12,textAlign:"left"}} onClick={()=>{ pushHist(); upd(sel,{text:romanize(selL.text)}); }}>영문으로 바꾸기 → {romanize(selL.text)}</button>}
              <FRow label="저장한 스타일">
                <div style={{display:"flex",flexWrap:"wrap",gap:4}}>
                  {styles.map(st=>(
                    <span key={st.name} style={SI.chip} title="눌러서 이 모양 입히기" onClick={()=>{ pushHist(); const ids=selSet(); setLayers(layers.map(l=>ids.has(l.id)&&l.type==="text"?{...l,...st.v}:l)); }}>
                      {st.name} <span title="스타일 지우기" style={{color:"#9ca3af",marginLeft:2}} onClick={e=>{ e.stopPropagation(); if(!confirm(`"${st.name}" 스타일을 지울까요?`)) return; const n=styles.filter(x=>x.name!==st.name); setStyles(n); sv("ds:__styles",n); }}>×</span>
                    </span>
                  ))}
                  <span style={{...SI.chip,borderStyle:"dashed"}} onClick={()=>{ const name=(prompt("이 글자 모양을 어떤 이름으로 저장할까요?")||"").trim(); if(!name) return; const v=Object.fromEntries(STYLE_KEYS.filter(k=>selL[k]!==undefined).map(k=>[k,selL[k]])); const n=[...styles.filter(x=>x.name!==name),{name,v}]; setStyles(n); sv("ds:__styles",n); toast("스타일을 저장했어요"); }}>+ 지금 모양 저장</span>
                </div>
              </FRow>
              <FRow label="폰트">
                <select style={SI.inp} value={selL.fontFamily} onChange={e=>upd(sel,{fontFamily:e.target.value})}>
                  {fonts.map(f=><option key={f.name} value={f.value}>{f.name}</option>)}
                </select>
              </FRow>
              <div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:6}}>
                <FRow label="크기"><input type="number" style={SI.inp} min={8} max={200} value={selL.fontSize} onChange={e=>upd(sel,{fontSize:Number(e.target.value)})} /></FRow>
                <FRow label="자간"><input type="number" style={SI.inp} min={-10} max={30} value={selL.letterSpacing||0} onChange={e=>upd(sel,{letterSpacing:Number(e.target.value)})} /></FRow>
              </div>
              <FRow label="가로 비율">
                <div style={{display:"flex",alignItems:"center",gap:6}}>
                  <input type="range" min={30} max={200} step={1} style={{flex:1,accentColor:"#3b82f6"}}
                    value={Math.round((selL.scaleX||1)*100)}
                    onChange={e=>upd(sel,{scaleX:Number(e.target.value)/100})} />
                  <span style={{fontSize:11,color:"#d97706",minWidth:34,textAlign:"right",fontWeight:600}}>
                    {Math.round((selL.scaleX||1)*100)}%
                  </span>
                </div>
                <div style={{display:"flex",gap:4,marginTop:4}}>
                  {[50,75,100,125,150].map(v=>(
                    <div key={v} onClick={()=>upd(sel,{scaleX:v/100})}
                      style={{...SI.chip,padding:"2px 6px",fontSize:10,
                        ...(Math.round((selL.scaleX||1)*100)===v?SI.chipA:{})}}>
                      {v}%
                    </div>
                  ))}
                </div>
              </FRow>
              <label style={{display:"flex",alignItems:"center",gap:6,fontSize:12,color:"#374151",cursor:"pointer"}}>
                <input type="checkbox" checked={!!selL.fitW} onChange={e=>upd(sel,{fitW:e.target.checked?160:undefined})} />
                긴 이름은 자동으로 좁히기
                {selL.fitW && <><input type="number" min={40} max={400} value={Math.round(selL.fitW)} onChange={e=>upd(sel,{fitW:Number(e.target.value)||160})} style={{...SI.inp,width:58}} /><span style={{color:"#9ca3af"}}>폭</span></>}
              </label>
              <FRow label="색상">
                <div style={{fontSize:11,color:"#6b7280",marginBottom:3}}>이 유니폼에 잘 보이는 색</div>
                <div style={{display:"flex",gap:4,marginBottom:6}}>{recColors.map(c=><div key={c} onClick={()=>upd(sel,{color:c})} style={{width:26,height:26,borderRadius:6,background:c,cursor:"pointer",border:selL.color===c?"2px solid #3b82f6":"1px solid #d9dde3"}} />)}</div>
                <div style={{display:"flex",flexWrap:"wrap",gap:3,marginBottom:4}}>{COLORS.map(c=><div key={c} onClick={()=>upd(sel,{color:c})} style={{width:20,height:20,borderRadius:3,background:c,cursor:"pointer",border:selL.color===c?"2px solid #3b82f6":"2px solid transparent"}} />)}</div>
                <input type="color" style={{...SI.inp,height:28}} value={selL.color} onChange={e=>upd(sel,{color:e.target.value})} />
              </FRow>
              <FRow label="외곽선">
                {/* 없음 버튼 */}
                <div style={{marginBottom:4}}>
                  <div onClick={()=>upd(sel,{strokeWidth:0})}
                    style={{display:"inline-flex",alignItems:"center",gap:4,padding:"2px 10px",borderRadius:5,fontSize:11,cursor:"pointer",
                      background:selL.strokeWidth===0?"#1d4ed8":"#ffffff",
                      border:selL.strokeWidth===0?"1px solid #3b82f6":"1px solid #d9dde3",
                      color:selL.strokeWidth===0?"white":"#4b5563",fontWeight:selL.strokeWidth===0?700:400}}>
                    없음
                  </div>
                </div>
                <div style={{display:"flex",flexWrap:"wrap",gap:3,marginBottom:4,opacity:selL.strokeWidth===0?0.35:1}}>
                  {COLORS.map(c=><div key={c} onClick={()=>upd(sel,{strokeColor:c,strokeWidth:selL.strokeWidth===0?2:selL.strokeWidth})}
                    style={{width:20,height:20,borderRadius:3,background:c,cursor:"pointer",border:selL.strokeColor===c?"2px solid #3b82f6":"2px solid transparent"}} />)}
                </div>
                <input type="color" style={{...SI.inp,height:28,opacity:selL.strokeWidth===0?0.35:1}}
                  value={selL.strokeColor} onChange={e=>upd(sel,{strokeColor:e.target.value,strokeWidth:selL.strokeWidth===0?2:selL.strokeWidth})} />
                <div style={{display:"flex",alignItems:"center",gap:6,marginTop:4}}>
                  <input type="range" min={0} max={10} step={0.5} style={{flex:1,accentColor:"#3b82f6"}}
                    value={selL.strokeWidth} onChange={e=>upd(sel,{strokeWidth:Number(e.target.value)})} />
                  <span style={{fontSize:10,color:"#6b7280",minWidth:20,textAlign:"right"}}>{selL.strokeWidth}</span>
                </div>
              </FRow>
              <FRow label="정렬">
                <div style={{display:"flex",gap:5}}>
                  {[["left","←"],["center","⬛"],["right","→"]].map(([v,l])=>(
                    <div key={v} style={{...SI.chip,...((selL.textAlign||"center")===v?SI.chipA:{})}} onClick={()=>upd(sel,{textAlign:v})}>{l}</div>
                  ))}
                </div>
              </FRow>
              <div style={{display:"flex",gap:5}}>
                <div style={{...SI.chip,...(selL.italic?SI.chipA:{})}} onClick={()=>upd(sel,{italic:!selL.italic})}>이탤릭</div>
              </div>
              {/* ── X/Y 좌표 조정 ── */}
              <FRow label="위치 (X / Y)">
                <div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:6}}>
                  <div>
                    <div style={{fontSize:9,color:"#6b7280",marginBottom:2}}>X (좌우)</div>
                    <div style={{display:"flex",alignItems:"center",gap:3}}>
                      <button onClick={()=>upd(sel,{x:Math.round(selL.x-1)})}
                        style={{width:20,height:24,background:"#ffffff",border:"1px solid #d9dde3",color:"#4b5563",borderRadius:4,cursor:"pointer",fontSize:12,lineHeight:1,flexShrink:0}}>‹</button>
                      <input type="number" style={{...SI.inp,textAlign:"center",padding:"3px 2px",fontSize:11}}
                        value={Math.round(selL.x)} onChange={e=>upd(sel,{x:Number(e.target.value)})}/>
                      <button onClick={()=>upd(sel,{x:Math.round(selL.x+1)})}
                        style={{width:20,height:24,background:"#ffffff",border:"1px solid #d9dde3",color:"#4b5563",borderRadius:4,cursor:"pointer",fontSize:12,lineHeight:1,flexShrink:0}}>›</button>
                    </div>
                  </div>
                  <div>
                    <div style={{fontSize:9,color:"#6b7280",marginBottom:2}}>Y (상하)</div>
                    <div style={{display:"flex",alignItems:"center",gap:3}}>
                      <button onClick={()=>upd(sel,{y:Math.round(selL.y-1)})}
                        style={{width:20,height:24,background:"#ffffff",border:"1px solid #d9dde3",color:"#4b5563",borderRadius:4,cursor:"pointer",fontSize:12,lineHeight:1,flexShrink:0}}>‹</button>
                      <input type="number" style={{...SI.inp,textAlign:"center",padding:"3px 2px",fontSize:11}}
                        value={Math.round(selL.y)} onChange={e=>upd(sel,{y:Number(e.target.value)})}/>
                      <button onClick={()=>upd(sel,{y:Math.round(selL.y+1)})}
                        style={{width:20,height:24,background:"#ffffff",border:"1px solid #d9dde3",color:"#4b5563",borderRadius:4,cursor:"pointer",fontSize:12,lineHeight:1,flexShrink:0}}>›</button>
                    </div>
                  </div>
                </div>
              </FRow>
              <SBtn full onClick={()=>delLayer(sel)} color="#fee2e2">🗑 삭제</SBtn>
            </div>
          )}
          {rTab==="props" && selL?.type==="logo" && (
            <div style={{display:"flex",flexDirection:"column",gap:10}}>
              <div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:6}}>
                <FRow label="너비"><input type="number" style={SI.inp} value={Math.round(selL.width)} onChange={e=>upd(sel,{width:Number(e.target.value)})} /></FRow>
                <FRow label="높이"><input type="number" style={SI.inp} value={Math.round(selL.height)} onChange={e=>upd(sel,{height:Number(e.target.value)})} /></FRow>
              </div>
              <FRow label="색 (그림 전체를 한 가지 색으로)">
                <div style={{display:"flex",flexWrap:"wrap",gap:3,marginBottom:4}}>
                  <div onClick={()=>upd(sel,{tint:undefined})} style={{padding:"2px 8px",borderRadius:4,cursor:"pointer",fontSize:11,background:!selL.tint?"#1d4ed8":"#ffffff",border:!selL.tint?"1px solid #3b82f6":"1px solid #d9dde3",color:!selL.tint?"white":"#4b5563"}}>원래 색</div>
                  {COLORS.map(c=><div key={c} onClick={()=>upd(sel,{tint:c})} style={{width:18,height:18,borderRadius:4,background:c,cursor:"pointer",border:selL.tint===c?"2px solid #3b82f6":"1px solid #d9dde3",boxSizing:"border-box"}} />)}
                </div>
                <input type="color" style={{...SI.inp,height:28}} value={selL.tint||"#ffffff"} onChange={e=>upd(sel,{tint:e.target.value})} />
              </FRow>
              <FRow label="외곽선">
                <div style={{display:"flex",flexWrap:"wrap",gap:3,marginBottom:4}}>
                  <div onClick={()=>upd(sel,{strokeWidth:0})} style={{padding:"2px 8px",borderRadius:4,cursor:"pointer",fontSize:11,background:!selL.strokeWidth?"#1d4ed8":"#ffffff",border:!selL.strokeWidth?"1px solid #3b82f6":"1px solid #d9dde3",color:!selL.strokeWidth?"white":"#4b5563"}}>없음</div>
                  {COLORS.map(c=><div key={c} onClick={()=>upd(sel,{strokeColor:c,strokeWidth:selL.strokeWidth||2})} style={{width:18,height:18,borderRadius:4,background:c,cursor:"pointer",border:selL.strokeWidth>0&&selL.strokeColor===c?"2px solid #3b82f6":"1px solid #d9dde3",boxSizing:"border-box"}} />)}
                </div>
                <input type="color" style={{...SI.inp,height:28}} value={selL.strokeColor||"#000000"} onChange={e=>upd(sel,{strokeColor:e.target.value,strokeWidth:selL.strokeWidth||2})} />
                <div style={{display:"flex",alignItems:"center",gap:6,marginTop:4}}>
                  <input type="range" min="0" max="8" step="0.5" style={{flex:1}} value={selL.strokeWidth||0} onChange={e=>upd(sel,{strokeWidth:Number(e.target.value),strokeColor:selL.strokeColor||"#000000"})} />
                  <span style={{fontSize:10,color:"#6b7280",minWidth:20,textAlign:"right"}}>{selL.strokeWidth||0}</span>
                </div>
              </FRow>
              <SBtn full onClick={()=>delLayer(sel)} color="#fee2e2">🗑 삭제</SBtn>
            </div>
          )}
          {rTab==="props" && !selL && <div style={{color:"#6b7280",fontSize:13,textAlign:"center",paddingTop:30,lineHeight:1.7}}>시안 위의 글자나 로고를 누르면<br/>여기서 글꼴·크기·색을 바꿀 수 있어요</div>}
          {rTab==="layers" && (
            <div style={{display:"flex",flexDirection:"column",gap:4}}>
              {layers.length===0&&<div style={{color:"#9ca3af",fontSize:12,textAlign:"center",paddingTop:20}}>레이어 없음</div>}
              {[...layers].reverse().map(l=>(
                <div key={l.id} style={{...SI.layerRow,...(sel===l.id?{border:"1px solid #3b82f6",background:"#dbeafe"}:{})}} onClick={()=>{setSel(l.id);setRTab("props");}}>
                  <span>{l.type==="text"?"✏️":"🖼"}</span>
                  <span style={{flex:1,overflow:"hidden",textOverflow:"ellipsis",whiteSpace:"nowrap",fontSize:12}}>{l.type==="text"?l.text:"로고"}</span>
                  <button onClick={e=>{e.stopPropagation();delLayer(l.id);}} style={{background:"#fee2e2",border:"none",color:"#111827",borderRadius:3,cursor:"pointer",fontSize:10,padding:"1px 5px"}}>✕</button>
                </div>
              ))}
            </div>
          )}
          {rTab==="clubs" && (()=>{
            const g={}; saves.forEach(x=>{ const c=x.club||x.custName; (g[c]=g[c]||[]).push(x); });
            const names=Object.keys(g).filter(c=>c.toLowerCase().includes(clubQ.toLowerCase())).sort((a,b)=>a.localeCompare(b,"ko"));
            return (
              <div style={{display:"flex",flexDirection:"column",gap:4}}>
                <input style={SI.inp} placeholder={`거래처 검색 (${Object.keys(g).length}곳)`} value={clubQ} onChange={e=>setClubQ(e.target.value)} />
                {names.slice(0,80).map(c=>(
                  <div key={c} style={{border:"1px solid #e5e7eb",borderRadius:8,background:openClub===c?"#eff4ff":"#ffffff"}}>
                    <div onClick={()=>{ setOpenClub(c); loadCust(g[c][0].key); }}
                      style={{display:"flex",justifyContent:"space-between",gap:6,padding:"8px 10px",cursor:"pointer",fontSize:13,fontWeight:600}}>
                      <span style={{overflow:"hidden",textOverflow:"ellipsis",whiteSpace:"nowrap"}}>{c}</span>
                      <span style={{color:"#6b7280",fontWeight:400,flexShrink:0}}>{g[c].length}</span>
                    </div>
                    {openClub===c && g[c].map(x=>(
                      <div key={x.key} style={{display:"flex",alignItems:"center",gap:4,padding:"5px 8px 5px 10px",borderTop:"1px solid #e5e7eb"}}>
                        <span onClick={()=>loadCust(x.key)} title={x.custName}
                          style={{flex:1,minWidth:0,fontSize:11,cursor:"pointer",color:custName===x.custName?"#1d4ed8":"#374151"}}>
                          <div style={{fontWeight:600}}>{[x.lines,x.uniform].filter(Boolean).join(" · ")||"표시 없음"}</div>
                          <div style={{color:"#6b7280",overflow:"hidden",textOverflow:"ellipsis",whiteSpace:"nowrap"}}>{x.custName}</div>
                        </span>
                        <button onClick={()=>dupCust(x.key)} style={{background:"#ffffff",border:"1px solid #d9dde3",borderRadius:4,padding:"2px 7px",fontSize:10,cursor:"pointer",flexShrink:0}}>복제</button>
                      </div>
                    ))}
                  </div>
                ))}
                {names.length>80 && <div style={{fontSize:11,color:"#6b7280",textAlign:"center"}}>검색해서 더 찾기</div>}
              </div>
            );
          })()}
          {rTab==="saves" && (
            <div style={{display:"flex",flexDirection:"column",gap:6}}>
              <div style={{fontSize:10,color:"#6b7280",marginBottom:4}}>
                거래처명 입력 후 [💾 저장] — 새로고침 후에도 유지됩니다
              </div>
              {saves.length===0 && (
                <div style={{color:"#9ca3af",fontSize:12,textAlign:"center",paddingTop:20}}>
                  저장된 시안 없음
                </div>
              )}
              <input style={SI.inp} placeholder={`시안 검색 (${saves.length}개)`} value={saveQ} onChange={e=>setSaveQ(e.target.value)} />
              {saves.filter(x=>(typeof x==="string"?x:x.custName||"").toLowerCase().includes(saveQ.toLowerCase())).slice(0,60).map(item=>{
                const k    = typeof item==="string" ? item : item.key;
                const name = typeof item==="string" ? item : item.custName;
                const date = typeof item==="string" ? null  : item.savedAt;
                const cnt  = typeof item==="string" ? null  : item.layerCount;
                return (
                  <div key={k} style={{background:"#ffffff",borderRadius:8,padding:"8px 10px",border:"1px solid #d9dde3"}}>
                    {/* 거래처명 + 삭제 */}
                    <div style={{display:"flex",alignItems:"center",gap:4,marginBottom:4}}>
                      <span style={{flex:1,fontSize:13,fontWeight:600,overflow:"hidden",textOverflow:"ellipsis",whiteSpace:"nowrap"}}>
                        {name}
                      </span>
                      <button onClick={()=>delCust(k)}
                        style={{background:"#fee2e2",border:"none",color:"#111827",borderRadius:4,padding:"2px 7px",fontSize:10,cursor:"pointer",flexShrink:0}}>
                        삭제
                      </button>
                    </div>
                    {/* 저장 날짜·시간 + 레이어 수 */}
                    <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:6}}>
                      <span style={{fontSize:10,color:"#6b7280"}}>
                        {[item.lines,item.uniform,date].filter(Boolean).join(" · ")||"날짜 없음"}
                      </span>
                      {cnt!=null && (
                        <span style={{fontSize:10,color:"#9ca3af"}}>
                          레이어 {cnt}개
                        </span>
                      )}
                    </div>
                    {/* 열기 버튼 */}
                    <SBtn full onClick={()=>loadCust(k)} color="#dbeafe">📂 열기</SBtn>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>
      {toast_ && <div style={{...A.toast,background:toast_.ok?"#d1fae5":"#fee2e2",zIndex:999}}>{toast_.m}</div>}
    </div>
  );
}
function TextLayerEl({layer,sel,onMD,onClick,editing,onEdit,onDone}){
  const t={left:"translateX(0)",center:"translateX(-50%)",right:"translateX(-100%)"}[layer.textAlign||"center"];
  const sx = fitScale(layer);
  const transformStr = `${t} scaleX(${sx})`;
  const st = {position:"absolute",left:layer.x,top:layer.y,transform:transformStr,cursor:"move",userSelect:"none",touchAction:"none",outline:sel?"2px solid #3b82f6":"2px solid transparent",outlineOffset:3,borderRadius:2,padding:"0 2px",whiteSpace:"pre",fontSize:layer.fontSize,fontFamily:layer.fontFamily,fontWeight:layer.fontWeight||"bold",fontStyle:layer.italic?"italic":"normal",color:layer.color,letterSpacing:(layer.letterSpacing||0)+"px",WebkitTextStroke:layer.strokeWidth>0?`${layer.strokeWidth}px ${layer.strokeColor}`:"0px transparent",paintOrder:"stroke fill",lineHeight:1.1};
  if(editing) return <input autoFocus defaultValue={layer.text} onFocus={e=>e.target.select()}
    onPointerDown={e=>e.stopPropagation()} onClick={e=>e.stopPropagation()}
    onBlur={e=>onDone(e.target.value)} onKeyDown={e=>{ if(e.key==="Enter"||e.key==="Escape") e.target.blur(); }}
    style={{...st,cursor:"text",userSelect:"text",outline:"2px dashed #3b82f6",background:"rgba(0,0,0,0.35)",border:"none",margin:0,fieldSizing:"content",minWidth:40,textAlign:layer.textAlign||"center"}} />;
  return <div data-lid={layer.id} onPointerDown={onMD} onClick={onClick} onDoubleClick={e=>{e.stopPropagation();onEdit();}} style={st}>
    {layer.text}{sel&&<Handles/>}
  </div>;
}
function LogoLayerEl({layer,sel,onMD,onRMD,onClick}){
  const [pt,setPt]=useState(null);
  useEffect(()=>{ let on=true; const q=logoPaint(layer); if(!q){ setPt(null); return; } q.then(o=>on&&setPt(o)).catch(()=>{}); return()=>{on=false;}; },[layer.src,layer.tint,layer.strokeColor,layer.strokeWidth,layer.width]);
  const pd=pt?pt.pad*layer.width:0;
  return <div style={{position:"absolute",left:layer.x,top:layer.y,width:layer.width,height:layer.height,outline:sel?"2px solid #3b82f6":"2px solid transparent",outlineOffset:2,cursor:"move",userSelect:"none",touchAction:"none"}} data-lid={layer.id} onPointerDown={onMD} onClick={onClick}>
    <img src={pt?pt.url:layer.src} style={{position:"absolute",left:-pd,top:-pd,width:layer.width+2*pd,height:layer.height+2*pd,maxWidth:"none",objectFit:pt?"fill":"contain",display:"block",pointerEvents:"none"}} alt="" draggable={false} />
    {sel&&<><Handles/><div onPointerDown={e=>{e.stopPropagation();onRMD(e);}} style={{position:"absolute",bottom:-6,right:-6,width:14,height:14,background:"#3b82f6",borderRadius:3,cursor:"se-resize",border:"2px solid white",boxSizing:"border-box"}} /></>}
  </div>;
}
function Handles(){
  return [{top:-5,left:-5},{top:-5,right:-5},{bottom:-5,left:-5},{bottom:-5,right:-5}].map((p,i)=>(
    <div key={i} style={{position:"absolute",width:8,height:8,background:"white",border:"1.5px solid #3b82f6",borderRadius:2,pointerEvents:"none",...p}} />
  ));
}
const D = {
  left:    { width:222,background:"#ffffff",border:"1px solid #e5e7eb",borderRadius:14,padding:12,display:"flex",flexDirection:"column",gap:18,overflowY:"auto",flexShrink:0 },
  pill:    { border:"1px solid #d9dde3",borderRadius:999,padding:"7px 14px",fontSize:13,background:"#ffffff",color:"#111827",cursor:"pointer",fontFamily:"inherit" },
  pillB:   { border:"1px solid #bfdbfe",borderRadius:999,padding:"7px 14px",fontSize:13,background:"#eff6ff",color:"#1d4ed8",cursor:"pointer",fontWeight:600,fontFamily:"inherit" },
  primary: { border:"none",borderRadius:10,padding:"9px 20px",fontSize:14,fontWeight:700,background:"#2563eb",color:"#ffffff",cursor:"pointer",fontFamily:"inherit" },
  cInput:  { background:"#ffffff",border:"1px solid #d9dde3",borderRadius:10,padding:"9px 12px",color:"#111827",fontSize:14,outline:"none",flex:1,minWidth:160 },
  preview: { position:"relative",width:PW,height:PH,background:"#1a1a2e",borderRadius:14,overflow:"hidden",border:"1px solid #e5e7eb",flexShrink:0 },
  drop:    { position:"absolute",inset:0,display:"flex",alignItems:"center",justifyContent:"center",textAlign:"center",color:"#9ca3af",fontSize:14 },
  right:   { width:252,background:"#ffffff",border:"1px solid #e5e7eb",borderRadius:14,display:"flex",flexDirection:"column",flexShrink:0,overflow:"hidden" },
  rTabs:   { display:"flex",borderBottom:"1px solid #e5e7eb" },
  rTab:    { flex:1,padding:"12px 2px",textAlign:"center",fontSize:13,fontWeight:600,color:"#6b7280",cursor:"pointer",transition:"all 0.15s" },
  rTabA:   { color:"#1d4ed8",borderBottom:"2px solid #2563eb",background:"#ffffff" },
};
const SI = {
  inp:      { background:"#ffffff",border:"1px solid #d9dde3",borderRadius:5,padding:"5px 7px",color:"#111827",fontSize:12,outline:"none",width:"100%",boxSizing:"border-box" },
  chip:     { padding:"3px 8px",borderRadius:5,background:"#ffffff",border:"1px solid #d9dde3",color:"#4b5563",cursor:"pointer",fontSize:11,fontWeight:500,userSelect:"none" },
  chipA:    { background:"#1d4ed8",border:"1px solid #3b82f6",color:"white" },
  layerRow: { display:"flex",alignItems:"center",gap:6,padding:"6px 8px",borderRadius:6,cursor:"pointer",background:"#ffffff",border:"1px solid #e5e7eb" },
};

/* ═══════════════════════════════════════════════════════
   SHARED UI PRIMITIVES
═══════════════════════════════════════════════════════ */
function SBtn({children,onClick,color="#64748b",full=false,style={}}){
  const [h,setH]=useState(false);
  return <button onClick={onClick} onMouseEnter={()=>setH(true)} onMouseLeave={()=>setH(false)}
    style={{background:h?color+"cc":color,border:"none",color:parseInt(color.slice(1,3),16)*.3+parseInt(color.slice(3,5),16)*.59+parseInt(color.slice(5,7),16)*.11>170?"#111827":"white",padding:"6px 11px",borderRadius:6,cursor:"pointer",fontSize:11,fontWeight:500,width:full?"100%":"auto",transition:"all 0.15s",whiteSpace:"nowrap",...style}}>{children}</button>;
}
function MBtn({children,onClick,red=false}){
  return <button onClick={onClick} style={{background:red?"#fee2e2":"#ffffff",border:"1px solid "+(red?"#ef4444":"#d9dde3"),color:"#111827",padding:"3px 8px",borderRadius:5,cursor:"pointer",fontSize:11,fontWeight:500,whiteSpace:"nowrap"}}>{children}</button>;
}
function Sec({title,children}){ return <div><div style={{fontSize:13,fontWeight:700,color:"#111827",marginBottom:8}}>{title}</div>{children}</div>; }
function FRow({label,children}){ return <div style={{marginBottom:6}}><div style={{fontSize:10,color:"#4b5563",marginBottom:3}}>{label}</div>{children}</div>; }
function Chip({children,active,onClick,green,red}){
  const bg=active?(green?"#d1fae5":red?"#fee2e2":"#1d4ed8"):"#ffffff";
  const bc=active?(green?"#059669":red?"#ef4444":"#3b82f6"):"#d9dde3";
  const cl=active?(green?"#047857":red?"#b91c1c":"white"):"#4b5563";
  return <div onClick={onClick} style={{padding:"4px 9px",borderRadius:6,background:bg,border:`1px solid ${bc}`,color:cl,cursor:"pointer",fontSize:11,fontWeight:500,userSelect:"none",whiteSpace:"nowrap"}}>{children}</div>;
}
function Modal({title,onClose,children,wide=false}){
  const isMob = window.innerWidth < 768;
  return <div style={{position:"fixed",inset:0,background:"rgba(0,0,0,0.78)",zIndex:200,display:"flex",
    alignItems:isMob?"flex-end":"center",justifyContent:"center",backdropFilter:"blur(4px)"}}
    onClick={e=>{if(e.target===e.currentTarget)onClose();}}>
    <div style={{background:"#ffffff",border:"1px solid #e5e7eb",
      borderRadius:isMob?"20px 20px 0 0":"14px",
      width:isMob?"100vw":wide?"min(700px,97vw)":"min(540px,97vw)",
      maxHeight:isMob?"92vh":"90vh",
      overflow:"hidden",display:"flex",flexDirection:"column"}}>
      <div style={{display:"flex",alignItems:"center",justifyContent:"space-between",padding:"16px 20px",borderBottom:"1px solid #e5e7eb",flexShrink:0}}>
        <span style={{fontSize:15,fontWeight:600}}>{title}</span>
        <button style={{background:"none",border:"none",color:"#6b7280",cursor:"pointer",fontSize:20,lineHeight:1,padding:"2px 6px"}} onClick={onClose}>✕</button>
      </div>
      <div style={{padding:"16px 20px",overflowY:"auto",flex:1,WebkitOverflowScrolling:"touch"}}>{children}</div>
    </div>
  </div>;
}
function EmptyState({icon,msg,sub}){ return <div style={{textAlign:"center",padding:"50px 0",color:"#9ca3af"}}><div style={{fontSize:40,marginBottom:8}}>{icon}</div><div style={{color:"#6b7280",fontWeight:500}}>{msg}</div>{sub&&<div style={{fontSize:12,marginTop:4}}>{sub}</div>}</div>; }
function THead({cols,style={}}){ return <div style={{display:"grid",gap:6,padding:"8px 14px",background:"#f3f4f6",fontSize:10,fontWeight:600,color:"#6b7280",textTransform:"uppercase",letterSpacing:"0.4px",...style}}>{cols.map((c,i)=><span key={i} style={{textAlign:c.align||"left"}}>{c.label}</span>)}</div>; }
function TypeBadge({type}){
  const m={동호회:"#1d4ed8",개인:"#64748b",대리점:"#7c3aed","학교/기관":"#a7f3d0",기타:"#64748b"};
  return <span style={{background:m[type]||"#64748b",color:"white",padding:"2px 6px",borderRadius:4,fontSize:10,fontWeight:600}}>{type}</span>;
}
function PayTag({method}){
  const bg={계좌이체:"#dbeafe",카드:"#f5f3ff",현금:"#d1fae5",카카오페이:"#fef3c7",네이버페이:"#14532d"}[method]||"#64748b";
  return <span style={{background:bg,color:"white",padding:"2px 6px",borderRadius:4,fontSize:10,fontWeight:500}}>{method||"-"}</span>;
}
function PaidBtn({paid,onClick}){
  return <button onClick={onClick} style={{background:paid?"#d1fae5":"#fee2e2",color:paid?"#047857":"#b91c1c",border:"none",borderRadius:5,padding:"5px 10px",cursor:"pointer",fontSize:11,fontWeight:600,whiteSpace:"nowrap"}}>{paid?"✓ 완료":"미수금"}</button>;
}
const GS = {
  page:    { display:"flex",flexDirection:"column",gap:0 },
  toolbar: { display:"flex",gap:8,marginBottom:14,flexWrap:"wrap",alignItems:"center" },
  sInp:    { background:"#ffffff",border:"1px solid #d9dde3",borderRadius:7,padding:"7px 12px",color:"#111827",fontSize:14,outline:"none" },
  sSel:    { background:"#ffffff",border:"1px solid #d9dde3",borderRadius:7,padding:"7px 10px",color:"#111827",fontSize:14,outline:"none",cursor:"pointer" },
  tbl:     { background:"#ffffff",borderRadius:12,overflow:"hidden",border:"1px solid #e5e7eb" },
  tRow:    { display:"grid",gap:6,padding:"9px 14px",alignItems:"center",borderTop:"1px solid #e5e7eb",fontSize:12 },
  fRow:    { marginBottom:12 },
  fLabel:  { fontSize:12,color:"#4b5563",fontWeight:500,marginBottom:5 },
  inp:     { background:"#ffffff",border:"1px solid #d9dde3",borderRadius:7,padding:"10px 12px",color:"#111827",fontSize:16,outline:"none",width:"100%",boxSizing:"border-box" },
  mBtns:   { display:"flex",gap:8,marginTop:16 },
  fGrid:   { display:"grid",gridTemplateColumns:"1fr 1fr",gap:10,marginBottom:4 },
  chips:   { display:"flex",flexWrap:"wrap",gap:5 },
};
function MFR({label,children}){ return <div style={GS.fRow}><div style={GS.fLabel}>{label}</div>{children}</div>; }
function SumPill({label,val,color}){ return <div style={{background:"#ffffff",border:"1px solid #d9dde3",borderRadius:7,padding:"6px 12px",display:"flex",flexDirection:"column",alignItems:"center"}}><span style={{fontSize:10,color:"#6b7280"}}>{label}</span><span style={{fontSize:13,fontWeight:600,color}}>{val}</span></div>; }
function StatBadge({label,val,color}){ return <div style={{background:"#ffffff",border:`1px solid ${color}33`,borderRadius:8,padding:"6px 12px",textAlign:"center"}}><div style={{fontSize:9,color:"#6b7280"}}>{label}</div><div style={{fontSize:13,fontWeight:700,color,marginTop:1}}>{val}</div></div>; }

/* ═══════════════════════════════════════════════════════
   알림 벨 컴포넌트
═══════════════════════════════════════════════════════ */
function NotifBell({ payments, groupOrders, onGoPage }) {
  const [open, setOpen] = useState(false);
  const ref = useRef(null);

  const unpaid = (payments||[]).filter(p => !p.paid);
  const overdue = (groupOrders||[]).filter(o => {
    if (o.status === "arrived" || !o.expectedAt) return false;
    return diffDays(o.expectedAt) < 0;
  });
  const soon = (groupOrders||[]).filter(o => {
    if (o.status === "arrived" || !o.expectedAt) return false;
    const d = diffDays(o.expectedAt);
    return d >= 0 && d <= 3;
  });

  const total = unpaid.length + overdue.length + soon.length;

  useEffect(() => {
    const fn = e => { if (ref.current && !ref.current.contains(e.target)) setOpen(false); };
    document.addEventListener("mousedown", fn);
    return () => document.removeEventListener("mousedown", fn);
  }, []);

  return (
    <div ref={ref} style={{ position:"relative" }}>
      <button onClick={() => setOpen(p => !p)} style={{
        background: total > 0 ? "rgba(239,68,68,0.15)" : "rgba(255,255,255,0.05)",
        border: `1px solid ${total > 0 ? "#ef4444" : "#d9dde3"}`,
        borderRadius: 8, padding:"5px 10px", cursor:"pointer", position:"relative",
        color: total > 0 ? "#b91c1c" : "#6b7280", fontSize:16, lineHeight:1
      }}>
        🔔
        {total > 0 && (
          <span style={{ position:"absolute", top:-6, right:-6, background:"#ef4444", color:"white",
            borderRadius:10, padding:"0 5px", fontSize:10, fontWeight:700, minWidth:16, textAlign:"center" }}>
            {total}
          </span>
        )}
      </button>

      {open && (
        <div style={{ position:"absolute", right:0, top:"calc(100% + 8px)", width:300,
          background:"#ffffff", border:"1px solid #e5e7eb", borderRadius:12, zIndex:500,
          boxShadow:"0 8px 32px rgba(15,23,42,0.10)", overflow:"hidden" }}>
          <div style={{ padding:"12px 14px", borderBottom:"1px solid #e5e7eb", fontWeight:600, fontSize:13 }}>
            🔔 알림 {total > 0 ? `(${total})` : ""}
          </div>
          <div style={{ maxHeight:380, overflowY:"auto" }}>
            {total === 0 && (
              <div style={{ padding:"24px", textAlign:"center", color:"#6b7280", fontSize:13 }}>
                ✅ 알림이 없습니다
              </div>
            )}
            {overdue.length > 0 && (
              <div>
                <div style={{ padding:"8px 14px", fontSize:10, fontWeight:700, color:"#ef4444",
                  background:"rgba(239,68,68,0.08)", textTransform:"uppercase" }}>🚨 납기 초과</div>
                {overdue.map(o => (
                  <div key={o.id} onClick={() => { onGoPage("grouporders"); setOpen(false); }}
                    style={{ padding:"10px 14px", borderBottom:"1px solid #e5e7eb", cursor:"pointer",
                      display:"flex", justifyContent:"space-between", alignItems:"center" }}
                    onMouseEnter={e=>e.currentTarget.style.background="#ffffff"}
                    onMouseLeave={e=>e.currentTarget.style.background=""}>
                    <div>
                      <div style={{ fontSize:13, fontWeight:600 }}>{o.customer}</div>
                      <div style={{ fontSize:11, color:"#4b5563" }}>{o.uniformName} · 납기 {o.expectedAt}</div>
                    </div>
                    <span style={{ color:"#ef4444", fontWeight:700, fontSize:12 }}>
                      D+{Math.abs(diffDays(o.expectedAt))}
                    </span>
                  </div>
                ))}
              </div>
            )}
            {soon.length > 0 && (
              <div>
                <div style={{ padding:"8px 14px", fontSize:10, fontWeight:700, color:"#d97706",
                  background:"rgba(245,158,11,0.08)", textTransform:"uppercase" }}>⚠️ 3일 이내 납기</div>
                {soon.map(o => (
                  <div key={o.id} onClick={() => { onGoPage("grouporders"); setOpen(false); }}
                    style={{ padding:"10px 14px", borderBottom:"1px solid #e5e7eb", cursor:"pointer",
                      display:"flex", justifyContent:"space-between", alignItems:"center" }}
                    onMouseEnter={e=>e.currentTarget.style.background="#ffffff"}
                    onMouseLeave={e=>e.currentTarget.style.background=""}>
                    <div>
                      <div style={{ fontSize:13, fontWeight:600 }}>{o.customer}</div>
                      <div style={{ fontSize:11, color:"#4b5563" }}>{o.uniformName}</div>
                    </div>
                    <span style={{ color:"#d97706", fontWeight:700, fontSize:12 }}>
                      D-{diffDays(o.expectedAt)}
                    </span>
                  </div>
                ))}
              </div>
            )}
            {unpaid.length > 0 && (
              <div>
                <div style={{ padding:"8px 14px", fontSize:10, fontWeight:700, color:"#7c3aed",
                  background:"rgba(167,139,250,0.08)", textTransform:"uppercase" }}>💳 미수금</div>
                {unpaid.slice(0, 5).map(p => (
                  <div key={p.id} onClick={() => { onGoPage("payments"); setOpen(false); }}
                    style={{ padding:"10px 14px", borderBottom:"1px solid #e5e7eb", cursor:"pointer",
                      display:"flex", justifyContent:"space-between", alignItems:"center" }}
                    onMouseEnter={e=>e.currentTarget.style.background="#ffffff"}
                    onMouseLeave={e=>e.currentTarget.style.background=""}>
                    <div>
                      <div style={{ fontSize:13, fontWeight:600 }}>{p.customerName}</div>
                      <div style={{ fontSize:11, color:"#4b5563" }}>{p.detail||"-"}</div>
                    </div>
                    <span style={{ color:"#ef4444", fontWeight:700, fontSize:12 }}>{won(p.amount)}</span>
                  </div>
                ))}
                {unpaid.length > 5 && (
                  <div style={{ padding:"8px 14px", fontSize:11, color:"#6b7280", textAlign:"center" }}>
                    외 {unpaid.length - 5}건 더보기
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

/* ═══════════════════════════════════════════════════════
   📅 캘린더 뷰 페이지
═══════════════════════════════════════════════════════ */
function CalendarPage({ db, isMobile }) {
  const { groupOrders } = db;
  const today = new Date();
  const [yr, setYr] = useState(today.getFullYear());
  const [mo, setMo] = useState(today.getMonth()); // 0-indexed
  const [sel, setSel] = useState(null);

  const firstDay = new Date(yr, mo, 1).getDay();
  const daysInMonth = new Date(yr, mo + 1, 0).getDate();
  const todayStr = td();

  // 이번 달 날짜별 주문 맵
  const orderMap = useMemo(() => {
    const map = {};
    (groupOrders || []).forEach(o => {
      if (!o.expectedAt) return;
      const [oy, om] = o.expectedAt.split("-").map(Number);
      if (oy === yr && om === mo + 1) {
        const day = parseInt(o.expectedAt.split("-")[2]);
        if (!map[day]) map[day] = [];
        map[day].push(o);
      }
    });
    return map;
  }, [groupOrders, yr, mo]);

  const prevMonth = () => { if (mo === 0) { setYr(y=>y-1); setMo(11); } else setMo(m=>m-1); setSel(null); };
  const nextMonth = () => { if (mo === 11) { setYr(y=>y+1); setMo(0); } else setMo(m=>m+1); setSel(null); };

  const selOrders = sel ? (orderMap[sel] || []) : [];
  const DAYS = ["일","월","화","수","목","금","토"];

  // 이번 달 전체 주문 요약
  const monthOrders = Object.values(orderMap).flat();
  const overdueInMonth = monthOrders.filter(o => o.status !== "arrived" && diffDays(o.expectedAt) < 0);

  return (
    <div>
      {/* 헤더 */}
      <div style={{ display:"flex", alignItems:"center", justifyContent:"space-between", marginBottom:16 }}>
        <button onClick={prevMonth} style={{ background:"#ffffff", border:"1px solid #d9dde3", color:"#111827",
          borderRadius:8, padding:"7px 14px", cursor:"pointer", fontSize:16 }}>‹</button>
        <div style={{ textAlign:"center" }}>
          <div style={{ fontSize:18, fontWeight:700, color:"#111827" }}>{yr}년 {mo+1}월</div>
          <div style={{ fontSize:11, color:"#6b7280", marginTop:2 }}>
            납기 {monthOrders.length}건 {overdueInMonth.length > 0 ? `· 초과 ${overdueInMonth.length}건` : ""}
          </div>
        </div>
        <button onClick={nextMonth} style={{ background:"#ffffff", border:"1px solid #d9dde3", color:"#111827",
          borderRadius:8, padding:"7px 14px", cursor:"pointer", fontSize:16 }}>›</button>
      </div>

      {/* 범례 */}
      <div style={{ display:"flex", gap:12, marginBottom:12, fontSize:11, color:"#4b5563", flexWrap:"wrap" }}>
        <span>🔴 납기초과</span><span>🟡 3일이내</span><span>🔵 진행중</span><span>🟢 입고완료</span>
      </div>

      {/* 캘린더 그리드 */}
      <div style={{ background:"#ffffff", borderRadius:14, border:"1px solid #e5e7eb", overflow:"hidden" }}>
        {/* 요일 헤더 */}
        <div style={{ display:"grid", gridTemplateColumns:"repeat(7,1fr)", background:"#f3f4f6" }}>
          {DAYS.map((d,i) => (
            <div key={d} style={{ padding:"10px 0", textAlign:"center", fontSize:11, fontWeight:600,
              color: i===0?"#ef4444":i===6?"#3b82f6":"#6b7280" }}>{d}</div>
          ))}
        </div>
        {/* 날짜 셀 */}
        <div style={{ display:"grid", gridTemplateColumns:"repeat(7,1fr)" }}>
          {Array.from({ length: firstDay }).map((_, i) => (
            <div key={`e${i}`} style={{ minHeight: isMobile?50:70, borderTop:"1px solid #e5e7eb" }}/>
          ))}
          {Array.from({ length: daysInMonth }).map((_, i) => {
            const day = i + 1;
            const dateStr = `${yr}-${String(mo+1).padStart(2,"0")}-${String(day).padStart(2,"0")}`;
            const dayOrders = orderMap[day] || [];
            const isToday = dateStr === todayStr;
            const isSelected = sel === day;
            const dayOfWeek = (firstDay + i) % 7;

            const hasDone    = dayOrders.some(o => o.status === "arrived");
            const hasOverdue = dayOrders.some(o => o.status !== "arrived" && diffDays(o.expectedAt) < 0);
            const hasSoon    = dayOrders.some(o => o.status !== "arrived" && diffDays(o.expectedAt) >= 0 && diffDays(o.expectedAt) <= 3);
            const hasNormal  = dayOrders.some(o => o.status !== "arrived" && diffDays(o.expectedAt) > 3);

            return (
              <div key={day} onClick={() => setSel(sel === day ? null : day)}
                style={{
                  minHeight: isMobile?50:70, borderTop:"1px solid #e5e7eb",
                  borderLeft: (firstDay + i) % 7 !== 0 ? "1px solid #e5e7eb" : "none",
                  padding: isMobile?"4px":"6px", cursor: dayOrders.length > 0 ? "pointer" : "default",
                  background: isSelected ? "#ffffff" : isToday ? "rgba(59,130,246,0.08)" : "",
                  transition:"background 0.1s"
                }}>
                <div style={{
                  width:24, height:24, borderRadius:"50%", display:"flex", alignItems:"center",
                  justifyContent:"center", fontSize:12, fontWeight:isToday?700:400, marginBottom:2,
                  background: isToday ? "#3b82f6" : "transparent",
                  color: isToday ? "white" : dayOfWeek===0 ? "#ef4444" : dayOfWeek===6 ? "#3b82f6" : "#4b5563"
                }}>{day}</div>
                {/* 주문 도트 */}
                <div style={{ display:"flex", flexWrap:"wrap", gap:2, marginTop:2 }}>
                  {hasOverdue && <span style={{ width:7, height:7, borderRadius:"50%", background:"#ef4444", display:"block" }}/>}
                  {hasSoon    && <span style={{ width:7, height:7, borderRadius:"50%", background:"#d97706", display:"block" }}/>}
                  {hasNormal  && <span style={{ width:7, height:7, borderRadius:"50%", background:"#3b82f6", display:"block" }}/>}
                  {hasDone    && <span style={{ width:7, height:7, borderRadius:"50%", background:"#059669", display:"block" }}/>}
                </div>
                {/* 모바일: 건수만 표시 */}
                {dayOrders.length > 0 && isMobile && (
                  <div style={{ fontSize:9, color:"#6b7280", marginTop:1 }}>{dayOrders.length}건</div>
                )}
                {/* PC: 주문명 표시 */}
                {!isMobile && dayOrders.slice(0,2).map((o,idx) => {
                  const st = GO_STEPS.find(s=>s.key===o.status)||GO_STEPS[0];
                  const dl = diffDays(o.expectedAt);
                  const dotColor = o.status==="arrived"?"#059669":dl<0?"#ef4444":dl<=3?"#d97706":"#3b82f6";
                  return (
                    <div key={idx} style={{ fontSize:9, color:"#1f2937", background: dotColor+"22",
                      borderLeft:`2px solid ${dotColor}`, borderRadius:"0 3px 3px 0",
                      padding:"1px 4px", marginTop:2, overflow:"hidden", textOverflow:"ellipsis", whiteSpace:"nowrap" }}>
                      {o.customer}
                    </div>
                  );
                })}
                {!isMobile && dayOrders.length > 2 && (
                  <div style={{ fontSize:9, color:"#6b7280", marginTop:1 }}>+{dayOrders.length-2}건</div>
                )}
              </div>
            );
          })}
        </div>
      </div>

      {/* 선택한 날 상세 */}
      {sel && selOrders.length > 0 && (
        <div style={{ marginTop:14 }}>
          <div style={{ fontSize:13, fontWeight:600, marginBottom:10, color:"#111827" }}>
            {mo+1}월 {sel}일 납기 주문 ({selOrders.length}건)
          </div>
          <div style={{ display:"flex", flexDirection:"column", gap:8 }}>
            {selOrders.map(o => {
              const dl = diffDays(o.expectedAt);
              const st = GO_STEPS.find(s=>s.key===o.status)||GO_STEPS[0];
              return (
                <div key={o.id} style={{ background:"#ffffff", borderRadius:10, padding:12,
                  border:`1px solid ${dl<0&&o.status!=="arrived"?"#ef4444":"#ffffff"}`,
                  display:"flex", justifyContent:"space-between", alignItems:"center" }}>
                  <div>
                    <div style={{ fontWeight:600, fontSize:14 }}>{o.customer}</div>
                    <div style={{ fontSize:12, color:"#4b5563", marginTop:2 }}>{o.uniformName} {o.qty?`· ${o.qty}벌`:""}</div>
                    <div style={{ marginTop:4 }}>
                      <span style={{ background:st.bg, border:`1px solid ${st.color}`, color:st.color,
                        borderRadius:5, padding:"2px 7px", fontSize:11, fontWeight:600 }}>{st.label}</span>
                    </div>
                  </div>
                  <div style={{ textAlign:"right" }}>
                    {o.status === "arrived"
                      ? <div style={{ color:"#059669", fontWeight:700 }}>✅ 입고완료</div>
                      : <div style={{ fontWeight:800, fontSize:18,
                          color: dl<0?"#ef4444":dl===0?"#f97316":dl<=3?"#d97706":"#6b7280" }}>
                          {dl<0?`D+${Math.abs(dl)}`:dl===0?"D-Day":`D-${dl}`}
                        </div>
                    }
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}
      {sel && selOrders.length === 0 && (
        <div style={{ marginTop:14, textAlign:"center", color:"#9ca3af", padding:20 }}>이 날은 납기 주문이 없습니다</div>
      )}
    </div>
  );
}

/* ═══════════════════════════════════════════════════════
   MODULE 2 — INVENTORY
═══════════════════════════════════════════════════════ */
function InventoryPage({db}){
  const {uniforms,equips,invHist,agencies,uSales=[],eSales=[],su,se,sih,sag,sus,ses,toast_}=db;
  const [tab,setTab]=useState("uniform");
  const [uMod,setUM]=useState(null);
  const [eMod,setEM]=useState(null);
  const [ioMod,setIO]=useState(null);
  const [outMod,setOM]=useState(null);  // 다중출고 모달
  const [agMod,setAM]=useState(null);

  const addU = async d=>{ const n=[{...d,id:gid()},...uniforms]; await su(n); toast_("유니폼 등록!"); };
  const updU = async d=>{ await su(uniforms.map(u=>u.id===d.id?{...u,...d}:u)); toast_("수정 완료!"); };
  const delU = async id=>{ await su(uniforms.filter(u=>u.id!==id)); toast_("삭제"); };
  const addE = async d=>{ const n=[{...d,id:gid()},...equips]; await se(n); toast_("용품 등록!"); };
  const delE = async id=>{ await se(equips.filter(e=>e.id!==id)); toast_("삭제"); };
  const addAg= async d=>{ const n=[{...d,id:gid()},...agencies]; await sag(n); toast_("대리점 등록!"); };
  const delAg= async id=>{ await sag(agencies.filter(a=>a.id!==id)); toast_("삭제"); };
  const doIO = async({type,itemId,mode,qty,sizeKey,agencyId,memo,date,priceType,payMethod})=>{
    const n=Number(qty); if(!n||n<=0)return;
    let nu=uniforms,ne=equips;
    if(type==="uniform"){ nu=uniforms.map(u=>{ if(u.id!==itemId)return u; const sz={...(u.sizes||{})}; sz[sizeKey]=Math.max(0,Number(sz[sizeKey]||0)+(mode==="in"?n:-n)); return{...u,sizes:sz}; }); await su(nu); }
    else{ ne=equips.map(e=>{ if(e.id!==itemId)return e; const s=Math.max(0,Number(e.stock||0)+(mode==="in"?n:-n)); return{...e,stock:s}; }); await se(ne); }
    const item=(type==="uniform"?uniforms:equips).find(x=>x.id===itemId);
    const ag=agencies.find(a=>a.id===agencyId);
    const nh=[{id:gid(),type,mode,itemId,itemName:item?.name||"",sizeKey:sizeKey||"",agencyId:agencyId||"",agencyName:ag?.name||"",qty:n,memo:memo||"",date:date||td()},...invHist];
    await sih(nh);
    // ── 출고 시 매출 자동 등록 ──
    if(mode==="out"){
      const PKEYS={대리점가:"agencyPrice",단체복가:"shopPrice",인터넷최저가:"netPrice",도매가:"friendPrice"};
      const pk=PKEYS[priceType]||"";
      const unitSale = pk&&item ? Number(item[pk]||0) : 0;
      const unitCost = item ? Number(item.costPrice||0) : 0;
      const saleEntry={
        id:gid(), source:"출고", date:date||td(),
        customer: ag?.name||"거래처 없음", agencyId:agencyId||"",
        orderType: type==="uniform"?"단품판매":"용품판매",
        itemName: item?.name||"",
        sizeKey: sizeKey||"",
        qty: n,
        detail: `${item?.name||""}${sizeKey?" "+sizeKey:""} ${n}${type==="uniform"?"벌":"개"}`,
        sales: unitSale*n,
        cost: unitCost*n,
        priceType: priceType||"",
        payMethod: payMethod||"미정",
        paid:false, tracking:"", memo:memo||"",
        isDelivery:false,
      };
      if(type==="uniform") await sus([saleEntry,...uSales]);
      else await ses([saleEntry,...eSales]);
      toast_(`📤 출고 완료 — ${item?.name||""||(sizeKey?" "+sizeKey:"")} ${n}${type==="uniform"?"벌":"개"} · 매출 자동 등록`);
    } else {
      toast_(mode==="in"?`입고 +${n}`:`출고 -${n}`);
    }
  };

  // ── 다중 출고 처리 ──
  const doMultiOut = async({items, agencyId, newAgency, recipient, autoSale=true, memo, date}) => {
    // 1) 신규 거래처 자동 등록
    let finalAgencyId = agencyId || "";
    let finalAgencyName = agencies.find(a=>a.id===agencyId)?.name || "";
    if(newAgency?.name?.trim()){
      const newAg = {
        id: gid(), name: newAgency.name.trim(),
        agType: newAgency.agType||"대리점", phone: newAgency.phone||"",
        bizNo: newAgency.bizNo||"", address:"", manager:"", memo:""
      };
      const updatedAg = [newAg, ...agencies];
      await sag(updatedAg);
      finalAgencyId   = newAg.id;
      finalAgencyName = newAg.name;
    }
    // 2) 각 아이템 재고 차감
    let nu = [...uniforms];
    const histEntries = [];
    let totalQty = 0;
    for(const it of items){
      const n = Number(it.qty); if(!n||n<=0) continue;
      nu = nu.map(u=>{
        if(u.id!==it.itemId) return u;
        const sz = {...(u.sizes||{})};
        sz[it.sizeKey] = Math.max(0, Number(sz[it.sizeKey]||0) - n);
        return {...u, sizes:sz};
      });
      const itemObj = uniforms.find(x=>x.id===it.itemId);
      histEntries.push({
        id:gid(), type:"uniform", mode:"out",
        itemId:it.itemId, itemName:itemObj?.name||"",
        sizeKey:it.sizeKey, qty:n,
        agencyId:finalAgencyId, agencyName:finalAgencyName,
        recipient: recipient||{}, memo:memo||"", date:date||td()
      });
      totalQty += n;
    }
    await su(nu);
    await sih([...histEntries, ...invHist]);

    // 3) uSales 자동 생성 (autoSale=true 일 때만)
    if(autoSale){
      // histEntries 기반으로 매핑 (qty=0 건너뛴 항목과 인덱스 일치 보장)
      const newSaleEntries = histEntries.map(h => {
        // 원본 items에서 같은 itemId+sizeKey 찾아 단가 정보 가져오기
        const origItem = items.find(x => x.itemId===h.itemId && x.sizeKey===h.sizeKey);
        return {
          id:         gid(),
          source:     "출고",
          date:       date || td(),
          customer:   finalAgencyName || "거래처 없음",
          agencyId:   finalAgencyId,
          orderType:  "단품판매",
          itemName:   h.itemName,
          sizeKey:    h.sizeKey,
          qty:        h.qty,
          detail:     `${h.itemName} ${h.sizeKey} ${h.qty}벌`,
          sales:      origItem?.sales  || 0,
          cost:       origItem?.cost   || 0,
          priceType:  origItem?.priceType || "",
          payMethod:  origItem?.payMethod || "미정",
          paid:       false,
          tracking:   "",
          memo:       memo || "",
          recipient:  recipient?.name ? recipient : null,
          isDelivery: !!(recipient?.name),
        };
      }).filter(x => x.itemName);
      await sus([...newSaleEntries, ...uSales]);
      toast_(`📤 출고 완료 — ${histEntries.length}종 총 ${totalQty}벌 · 매출 ${newSaleEntries.length}건 자동 등록`);
    } else {
      toast_(`📤 출고 완료 — ${histEntries.length}종 총 ${totalQty}벌`);
    }
  };

  // ── CSV 파싱 헬퍼 ──
  const parseCSV = (text) => {
    const lines = text.trim().split(/\r?\n/);
    const headers = lines[0].split(",").map(h=>h.replace(/^"|"$/g,"").trim());
    return lines.slice(1).filter(l=>l.trim()).map(line=>{
      // 쉼표 파싱 (따옴표 안 쉼표 보호)
      const cols = []; let cur="", inQ=false;
      for(const c of line){ if(c==='"'){inQ=!inQ;}else if(c===","&&!inQ){cols.push(cur.trim());cur="";}else{cur+=c;} }
      cols.push(cur.trim());
      const row={};
      headers.forEach((h,i)=>{ row[h]=(cols[i]||"").replace(/^"|"$/g,"").trim(); });
      return row;
    });
  };

  // ── CSV 임포트 처리 ──
  const [importMod, setImportMod] = useState(null); // {rows, type}
  const [dragOver, setDragOver] = useState(false);

  const handleCSVFile = (file) => {
    if(!file) return;
    const reader = new FileReader();
    reader.onload = (e) => {
      try {
        const rows = parseCSV(e.target.result);
        if(!rows.length){ toast_("데이터가 없습니다", false); return; }
        // 유니폼 시트인지 용품 시트인지 판별
        const keys = Object.keys(rows[0]);
        const isUniform = keys.includes("유니폼명") || keys.includes("이름");
        const isEquip   = keys.includes("카테고리") || keys.includes("제품명");
        const type = isUniform ? "uniform" : isEquip ? "equip" : "uniform";
        setImportMod({ rows, type, filename: file.name });
      } catch(err) { toast_("CSV 파싱 오류: "+err.message, false); }
    };
    reader.readAsText(file, "UTF-8");
  };

  const handleDrop = (e) => {
    e.preventDefault(); setDragOver(false);
    const file = e.dataTransfer.files[0];
    if(file && (file.name.endsWith(".csv") || file.name.endsWith(".xlsx"))){
      handleCSVFile(file);
    } else { toast_("CSV 파일만 지원합니다", false); }
  };

  // ── 구글시트 템플릿 다운로드 ──
  const downloadUniTemplate = () => {
    exportCSV("티밸런스_유니폼재고_템플릿.csv",
      ["유니폼명","연도","대리점가","단체복가","인터넷최저가","도매가","원가","75","80","85","90","95","100","105","110","115","120"],
      [
        ["y25-01_스카이웨이브(블루)","2025","42000","45000","38000","35000","28000","0","5","10","15","12","8","5","3","1","0","0"],
        ["y25-02_그라비티(레드&블루)","2025","40000","43000","36000","33000","27000","0","3","7","10","8","5","3","1","0","0","0"],
      ]
    );
    toast_("유니폼 템플릿 다운로드!");
  };
  const downloadEquipTemplate = () => {
    exportCSV("티밸런스_용품재고_템플릿.csv",
      ["카테고리","제품명","색상/규격","그립","재고수량","메모"],
      [
        ["라켓","티바 샘소노프 올라운드","기본","FL","5",""],
        ["러버","테너지05","레드","","10",""],
        ["공","니타쿠 3스타","흰색","","24","1박스=24개"],
      ]
    );
    toast_("용품 템플릿 다운로드!");
  };

  const totalU=uniforms.reduce((s,u)=>s+Object.values(u.sizes||{}).reduce((a,v)=>a+Number(v||0),0),0);
  const totalE=equips.reduce((s,e)=>s+Number(e.stock||0),0);
  const lowU=uniforms.filter(u=>Object.values(u.sizes||{}).some(v=>Number(v||0)>0&&Number(v||0)<=3));
  const zeroE=equips.filter(e=>Number(e.stock||0)===0);

  return(
    <div>
      <div style={{display:"flex",gap:10,marginBottom:16,flexWrap:"wrap"}}>
        <StatBadge label="유니폼 총재고" val={totalU+"벌"} color="#3b82f6"/>
        <StatBadge label="용품 총재고" val={totalE+"개"} color="#059669"/>
        <StatBadge label="재고부족 유니폼" val={lowU.length+"종"} color="#d97706"/>
        <StatBadge label="품절 용품" val={zeroE.length+"종"} color="#ef4444"/>
      </div>

      {/* ── 구글시트 연동 안내 박스 ── */}
      <div style={{background:"#ffffff",border:"1px solid #dbeafe",borderRadius:12,padding:"12px 16px",marginBottom:14}}>
        <div style={{display:"flex",alignItems:"center",gap:8,marginBottom:8}}>
          <span style={{fontSize:16}}>📊</span>
          <span style={{fontWeight:600,fontSize:13,color:"#1d4ed8"}}>구글시트 연동 가이드</span>
        </div>
        <div style={{fontSize:12,color:"#6b7280",lineHeight:1.8,marginBottom:10}}>
          1. 아래 <b style={{color:"#111827"}}>템플릿 다운로드</b> → 구글 드라이브에 업로드<br/>
          2. 구글 시트에서 데이터 입력<br/>
          3. <b style={{color:"#111827"}}>파일 → 다운로드 → CSV</b> 로 저장<br/>
          4. 아래 <b style={{color:"#111827"}}>드래그&드롭 영역</b>에 파일을 올리면 자동 등록!
        </div>
        <div style={{display:"flex",gap:8,flexWrap:"wrap"}}>
          <SBtn onClick={downloadUniTemplate} color="#1d4ed8">📥 유니폼 템플릿</SBtn>
          <SBtn onClick={downloadEquipTemplate} color="#a7f3d0">📥 용품 템플릿</SBtn>
        </div>
      </div>

      {/* ── CSV 드래그&드롭 영역 ── */}
      <div
        onDrop={handleDrop}
        onDragOver={e=>{e.preventDefault();setDragOver(true);}}
        onDragLeave={()=>setDragOver(false)}
        style={{
          border:`2px dashed ${dragOver?"#3b82f6":"#d9dde3"}`,
          borderRadius:12, padding:"20px 16px", textAlign:"center",
          marginBottom:16, cursor:"pointer", transition:"all 0.2s",
          background: dragOver?"rgba(59,130,246,0.08)":"transparent"
        }}
        onClick={()=>{ const inp=document.createElement("input"); inp.type="file"; inp.accept=".csv"; inp.onchange=e=>handleCSVFile(e.target.files[0]); inp.click(); }}
      >
        <div style={{fontSize:28,marginBottom:6}}>{dragOver?"⬇️":"📂"}</div>
        <div style={{fontSize:13,fontWeight:600,color:dragOver?"#1d4ed8":"#6b7280"}}>
          {dragOver?"파일을 놓으세요!":"CSV 파일을 여기에 드래그하거나 클릭해서 선택"}
        </div>
        <div style={{fontSize:11,color:"#9ca3af",marginTop:4}}>
          구글시트에서 내보낸 .csv 파일 지원
        </div>
      </div>

      <div style={{display:"flex",gap:6,marginBottom:16}}>
        {[["uniform","👕 유니폼"],["equip","🏓 용품"],["history","📋 입출고"],["agency","🏪 대리점"]].map(([k,l])=>(
          <div key={k} style={{padding:"7px 14px",borderRadius:8,background:tab===k?"#ffffff":"transparent",border:tab===k?"1px solid #3b82f6":"1px solid #d9dde3",color:tab===k?"#111827":"#6b7280",cursor:"pointer",fontSize:12,fontWeight:500}} onClick={()=>setTabSaved(k)}>{l}</div>
        ))}
      </div>
      {tab==="uniform"&&<>
        {lowU.length>0&&<details style={{background:"#ffffff",border:"1px solid #e5e7eb",borderRadius:12,padding:"10px 14px",marginBottom:12,fontSize:13,color:"#111827"}}>
          <summary style={{cursor:"pointer",fontWeight:600}}>재고 부족 <span style={{color:"#d97706"}}>{lowU.length}종</span> <span style={{fontWeight:400,color:"#6b7280",fontSize:12}}>눌러서 펼치면 3벌 이하로 남은 사이즈만 숫자로 보여요</span></summary>
          <div style={{marginTop:10,maxHeight:360,overflow:"auto",border:"1px solid #e5e7eb",borderRadius:10}}>
            {(()=>{ const ks=[...new Set(lowU.flatMap(u=>Object.keys(u.sizes||{})))].sort((x,y)=>Number(x)-Number(y));
              const th={position:"sticky",top:0,background:"#f3f4f6",padding:"6px 8px",fontSize:12,fontWeight:600,color:"#6b7280",textAlign:"center",borderBottom:"1px solid #e5e7eb"};
              return <table style={{borderCollapse:"collapse",width:"100%",fontSize:13}}>
                <thead><tr><th style={{...th,textAlign:"left"}}>유니폼</th>{ks.map(k=><th key={k} style={th}>{k}</th>)}</tr></thead>
                <tbody>{lowU.map(u=><tr key={u.id||u.name} style={{borderBottom:"1px solid #f3f4f6"}}>
                  <td style={{padding:"6px 8px",whiteSpace:"nowrap"}}>{u.name}</td>
                  {ks.map(k=>{ const v=Number(u.sizes?.[k]||0), low=v>0&&v<=3;
                    return <td key={k} style={{padding:"6px 8px",textAlign:"center",fontWeight:low?700:400,color:low?"#b45309":"#d1d5db",background:low?"#fffbeb":"transparent"}}>{low?v:"·"}</td>; })}
                </tr>)}</tbody>
              </table>; })()}
          </div>
        </details>}
        <UniformListView uniforms={uniforms} onEdit={u=>setUM({mode:"edit",data:u})} onDel={delU} onIO={d=>d.mode==="out"?setOM(d.item):setIO(d)} onAdd={()=>setUM("add")}/>
      </>}
      {tab==="equip"&&<>
        {zeroE.length>0&&<div style={{background:"rgba(239,68,68,0.1)",border:"1px solid #ef4444",borderRadius:8,padding:"8px 14px",marginBottom:12,color:"#b91c1c",fontSize:12}}>🚫 품절: {zeroE.map(e=>e.name).join(", ")}</div>}
        <div style={GS.toolbar}><div style={{fontWeight:600}}>용품 목록</div><SBtn onClick={()=>setEM("add")} color="#059669" style={{marginLeft:"auto"}}>+ 용품 등록</SBtn></div>
        {equips.length===0?<EmptyState icon="🏓" msg="등록된 용품 없음"/>:
          <div style={GS.tbl}>
            <div style={{...GS.tRow,gridTemplateColumns:"90px 1fr 100px 70px 70px 130px",background:"#f3f4f6",borderTop:"none",fontSize:10,fontWeight:600,color:"#6b7280"}}>
              <span>카테고리</span><span>제품명</span><span>세부정보</span><span style={{textAlign:"center"}}>재고</span><span></span><span style={{textAlign:"center"}}>관리</span>
            </div>
            {equips.map(e=>{ const s=Number(e.stock||0); return(
              <div key={e.id} style={{...GS.tRow,gridTemplateColumns:"90px 1fr 100px 70px 70px 130px"}}>
                <span style={{background:"#ffffff",color:"#4b5563",padding:"2px 6px",borderRadius:4,fontSize:10,textAlign:"center"}}>{e.category}</span>
                <span style={{fontWeight:500}}>{e.name}</span>
                <span style={{fontSize:11,color:"#6b7280"}}>{[e.grip,e.color].filter(Boolean).join("·")}</span>
                <span style={{textAlign:"center",fontWeight:700,color:s===0?"#ef4444":s<=3?"#d97706":"#059669"}}>{s===0?"품절":s}</span>
                <span></span>
                <div style={{display:"flex",gap:4,justifyContent:"center"}}>
                  <SBtn onClick={()=>setIO({type:"equip",item:e,mode:"in"})} color="#1d4ed8">입고</SBtn>
                  <SBtn onClick={()=>setIO({type:"equip",item:e,mode:"out"})} color="#64748b">출고</SBtn>
                  <SBtn onClick={()=>delE(e.id)} color="#fee2e2">🗑</SBtn>
                </div>
              </div>
            );})}
          </div>
        }
      </>}
      {tab==="history"&&<>
        {invHist.length===0?<EmptyState icon="📋" msg="내역 없음"/>:
          <div style={GS.tbl}>
            <div style={{...GS.tRow,gridTemplateColumns:"90px 60px 1fr 80px 60px 90px 1fr",background:"#f3f4f6",borderTop:"none",fontSize:10,fontWeight:600,color:"#6b7280"}}>
              <span>날짜</span><span>구분</span><span>제품명</span><span>사이즈</span><span>수량</span><span>거래처</span><span>메모</span>
            </div>
            {invHist.slice(0,100).map(h=>(
              <div key={h.id} style={{...GS.tRow,gridTemplateColumns:"90px 60px 1fr 80px 60px 90px 1fr"}}>
                <span style={{fontSize:11,color:"#4b5563"}}>{h.date}</span>
                <span style={{background:h.mode==="in"?"#1d4ed8":"#64748b",color:"white",padding:"1px 6px",borderRadius:4,fontSize:10,textAlign:"center"}}>{h.mode==="in"?"입고":"출고"}</span>
                <span style={{fontWeight:500}}>{h.itemName}</span>
                <span style={{fontSize:11,color:"#6b7280"}}>{h.sizeKey||"-"}</span>
                <span style={{fontWeight:700,color:h.mode==="in"?"#3b82f6":"#dc2626"}}>{h.mode==="in"?"+":"-"}{h.qty}</span>
                <span style={{fontSize:11,color:"#6b7280"}}>{h.agencyName||"-"}</span>
                <span style={{fontSize:11,color:"#6b7280"}}>{h.memo||"-"}</span>
              </div>
            ))}
          </div>
        }
      </>}
      {tab==="agency"&&<>
        <div style={GS.toolbar}><div style={{fontWeight:600}}>대리점 목록</div><SBtn onClick={()=>setAM(true)} color="#8b5cf6" style={{marginLeft:"auto"}}>+ 대리점 등록</SBtn></div>
        {agencies.length===0?<EmptyState icon="🏪" msg="등록된 대리점 없음"/>:
          <div style={{display:"grid",gridTemplateColumns:"repeat(auto-fill,minmax(260px,1fr))",gap:12}}>
            {agencies.map(a=>(
              <div key={a.id} style={{background:"#ffffff",border:"1px solid #e5e7eb",borderRadius:10,padding:14}}>
                <div style={{fontWeight:600,fontSize:14,marginBottom:6}}>{a.name}</div>
                {a.phone&&<div style={{fontSize:12,color:"#4b5563",marginBottom:3}}>📞 {a.phone}</div>}
                {a.address&&<div style={{fontSize:12,color:"#4b5563",marginBottom:3}}>📍 {a.address}</div>}
                {a.manager&&<div style={{fontSize:12,color:"#4b5563",marginBottom:3}}>👤 {a.manager}</div>}
                <div style={{marginTop:8}}><SBtn onClick={()=>delAg(a.id)} color="#fee2e2">삭제</SBtn></div>
              </div>
            ))}
          </div>
        }
      </>}

      {uMod==="add"&&<UniformModal onClose={()=>setUM(null)} onSave={d=>{addU(d);setUM(null);}}/>}
      {uMod?.mode==="edit"&&<UniformModal initial={uMod.data} onClose={()=>setUM(null)} onSave={d=>{updU({...uMod.data,...d});setUM(null);}}/>}
      {eMod==="add"&&<EquipModal onClose={()=>setEM(null)} onSave={d=>{addE(d);setEM(null);}}/>}
      {agMod&&<AgencyModal onClose={()=>setAM(null)} onSave={d=>{addAg(d);setAM(null);}}/>}
      {ioMod&&<IOModal modal={ioMod} agencies={agencies} onClose={()=>setIO(null)} onSave={async d=>{await doIO(d);setIO(null);}}/>}
      {outMod&&<MultiOutModal initItem={outMod} uniforms={uniforms} agencies={agencies}
        onClose={()=>setOM(null)}
        onSave={async d=>{await doMultiOut(d);setOM(null);}}
      />}
      {importMod&&<CSVImportModal modal={importMod} uniforms={uniforms} equips={equips}
        onClose={()=>setImportMod(null)}
        onSaveUniforms={async(arr)=>{
  // upsert: 이름이 같으면 업데이트(id·imgSrc 유지), 새 이름이면 추가
  let updated=0, added=0;
  const merged = [...uniforms]; // 기존 목록 복사
  arr.forEach(incoming=>{
    const idx = merged.findIndex(u=>
      u.name?.trim().toLowerCase() === incoming.name?.trim().toLowerCase()
    );
    if(idx >= 0){
      // 기존 유니폼: id·imgSrc 유지, 나머지 덮어쓰기
      merged[idx] = { ...merged[idx], ...incoming, id:merged[idx].id, imgSrc:merged[idx].imgSrc };
      updated++;
    } else {
      merged.unshift(incoming); // 새 항목은 맨 앞에 추가
      added++;
    }
  });
  await su(merged);
  toast_(`✅ 업데이트 ${updated}종 / 신규 ${added}종 가져오기 완료!`);
  setImportMod(null);
}}
        onSaveEquips={async(arr)=>{ await se([...arr,...equips]); toast_(`용품 ${arr.length}종 가져오기 완료!`); setImportMod(null); }}
      />}
    </div>
  );
}
function UniformListView({ uniforms, onEdit, onDel, onIO, onAdd }) {
  // ── 재고현황 CSV 다운로드 ──
  const downloadStockCSV = () => {
    const PRICE_LABELS = [
      ["agencyPrice","대리점가"],["shopPrice","단체복가"],
      ["netPrice","인터넷최저가"],["friendPrice","도매가"],["costPrice","원가"]
    ];
    const SZLIST = ["75","80","85","90","95","100","105","110","115","120"];
    // 헤더
    const headers = [
      "유니폼명","연도",
      ...PRICE_LABELS.map(([,l])=>l),
      ...SZLIST, "총수량"
    ];
    // 데이터 행
    const rows = uniforms.map(u => {
      const sizes = u.sizes || {};
      const szVals = SZLIST.map(s => sizes[s] ?? 0);
      const total  = szVals.reduce((a,b)=>a+Number(b),0);
      return [
        u.name || "",
        u.year || "",
        ...PRICE_LABELS.map(([k]) => u[k] ? Number(u[k]).toLocaleString() : ""),
        ...szVals,
        total
      ];
    });
    // CSV 생성 (BOM 포함 → 엑셀 한글 깨짐 방지)
    const csv = [headers, ...rows]
      .map(r => r.map(v => `"${String(v).replace(/"/g,'""')}"`).join(","))
      .join("\n");
    const blob = new Blob(["\uFEFF"+csv], {type:"text/csv;charset=utf-8;"});
    const url  = URL.createObjectURL(blob);
    const a    = document.createElement("a");
    a.href = url;
    a.download = `재고현황_${new Date().toLocaleDateString("ko-KR").replace(/\. /g,"-").replace(".","")}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };
  const years = useMemo(() => {
    const ys = [...new Set(uniforms.map(u => u.year).filter(Boolean))].sort((a,b) => b-a);
    return ["전체", ...ys];
  }, [uniforms]);

  const [selYear, setSelYear] = useState("전체");
  const [sortMode, setSortMode] = useState("default"); // default | nostock | lowstock
  const [search, setSearch] = useState("");

  const filtered = useMemo(() => {
    let list = uniforms.filter(u => {
      const yearOk = selYear === "전체" || String(u.year) === String(selYear);
      const searchOk = !search || u.name.includes(search);
      return yearOk && searchOk;
    });
    if (sortMode === "nostock") {
      list = [...list].sort((a, b) => {
        const totA = Object.values(a.sizes||{}).reduce((s,v)=>s+Number(v||0),0);
        const totB = Object.values(b.sizes||{}).reduce((s,v)=>s+Number(v||0),0);
        return totA - totB;
      });
    } else if (sortMode === "lowstock") {
      list = [...list].sort((a, b) => {
        const zeroA = Object.values(a.sizes||{}).filter(v=>Number(v||0)===0).length;
        const zeroB = Object.values(b.sizes||{}).filter(v=>Number(v||0)===0).length;
        return zeroB - zeroA;
      });
    }
    return list;
  }, [uniforms, selYear, sortMode, search]);

  const isBarMode = sortMode === "nostock" || sortMode === "lowstock";

  return (
    <div>
      {/* 툴바 */}
      <div style={{display:"flex",gap:8,marginBottom:12,flexWrap:"wrap",alignItems:"center"}}>
        <input style={{...GS.sInp,flex:1,minWidth:120,maxWidth:200}} placeholder="유니폼 검색..." value={search} onChange={e=>setSearch(e.target.value)}/>
        <SBtn onClick={downloadStockCSV} color="#a7f3d0" style={{}}>⬇ 재고현황 다운로드</SBtn>
        <SBtn onClick={onAdd} color="#3b82f6" style={{}}>+ 유니폼 등록</SBtn>
      </div>

      {/* 년도 필터 */}
      <div style={{display:"flex",gap:5,marginBottom:10,flexWrap:"wrap",alignItems:"center"}}>
        <span style={{fontSize:11,color:"#6b7280",marginRight:2}}>년도</span>
        {years.map(y => (
          <div key={y} onClick={()=>setSelYear(y)} style={{
            padding:"4px 12px", borderRadius:20, cursor:"pointer", fontSize:11, fontWeight:500,
            background: selYear===y ? "#fef3c7" : "#ffffff",
            border: selYear===y ? "1px solid #d97706" : "1px solid #d9dde3",
            color: selYear===y ? "#92400e" : "#4b5563",
          }}>{y}{y!=="전체"?"년":""}</div>
        ))}
      </div>

      {/* 정렬 방식 */}
      <div style={{display:"flex",gap:5,marginBottom:14,flexWrap:"wrap",alignItems:"center"}}>
        <span style={{fontSize:11,color:"#6b7280",marginRight:2}}>정렬</span>
        {[
          ["default","기본순"],
          ["nostock","재고 없는 순 📊"],
          ["lowstock","품절 사이즈 많은 순"],
        ].map(([k,l]) => (
          <div key={k} onClick={()=>setSortMode(k)} style={{
            padding:"4px 12px", borderRadius:20, cursor:"pointer", fontSize:11, fontWeight:500,
            background: sortMode===k ? "#dbeafe" : "#ffffff",
            border: sortMode===k ? "1px solid #3b82f6" : "1px solid #d9dde3",
            color: sortMode===k ? "#1d4ed8" : "#4b5563",
          }}>{l}</div>
        ))}
      </div>

      <div style={{fontSize:12,color:"#6b7280",marginBottom:10}}>
        {filtered.length}종 {isBarMode && <span style={{color:"#d97706"}}>· 🔴 품절 사이즈</span>}
      </div>

      {filtered.length === 0 ? <EmptyState icon="👕" msg="해당 조건의 유니폼 없음"/> :

        /* ── 바 뷰 (재고 없는 순) ── */
        isBarMode ? (
          <div style={{display:"flex",flexDirection:"column",gap:10}}>
            {filtered.map(u => {
              const sizes = u.sizes || {};
              const sizeEntries = Object.entries(sizes);
              const tot = sizeEntries.reduce((a,[,v])=>a+Number(v||0),0);
              const maxQty = Math.max(...sizeEntries.map(([,v])=>Number(v||0)), 1);
              const zeroCnt = sizeEntries.filter(([,v])=>Number(v||0)===0).length;
              const low = tot > 0 && tot <= 5;
              return (
                <div key={u.id} style={{
                  background:"#ffffff", borderRadius:12,
                  border:`1px solid ${tot===0?"#ef4444":zeroCnt>0?"#d97706":"#ffffff"}`,
                  padding:"12px 14px"
                }}>
                  {/* 헤더 */}
                  <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:10}}>
                    <div>
                      <span style={{fontWeight:700,fontSize:14}}>{u.name}</span>
                      <span style={{fontSize:11,color:"#6b7280",marginLeft:8}}>{u.year}년도</span>
                    </div>
                    <div style={{display:"flex",alignItems:"center",gap:8}}>
                      <span style={{
                        fontWeight:800, fontSize:16,
                        color: tot===0?"#ef4444":low?"#d97706":"#059669"
                      }}>총 {tot}벌</span>
                      {zeroCnt>0 && <span style={{background:"rgba(239,68,68,0.15)",border:"1px solid #ef4444",color:"#b91c1c",borderRadius:5,padding:"1px 7px",fontSize:10}}>품절 {zeroCnt}사이즈</span>}
                    </div>
                  </div>

                  {/* 사이즈별 재고 바 */}
                  {sizeEntries.length > 0 ? (
                    <div style={{display:"flex",flexDirection:"column",gap:5}}>
                      {sizeEntries.map(([sz, qty]) => {
                        const q = Number(qty||0);
                        const pct = Math.round((q/maxQty)*100);
                        const isEmpty = q === 0;
                        const isLow = q > 0 && q <= 3;
                        const barColor = isEmpty ? "#ef4444" : isLow ? "#d97706" : "#3b82f6";
                        return (
                          <div key={sz} style={{display:"flex",alignItems:"center",gap:8}}>
                            <div style={{
                              width:36, textAlign:"right", fontSize:11, fontWeight:600,
                              color: isEmpty ? "#ef4444" : isLow ? "#d97706" : "#4b5563",
                              flexShrink:0
                            }}>{sz}</div>
                            <div style={{flex:1,height:18,background:"#ffffff",borderRadius:4,overflow:"hidden",position:"relative"}}>
                              {isEmpty
                                ? <div style={{height:"100%",width:"100%",background:"rgba(239,68,68,0.2)",
                                    display:"flex",alignItems:"center",justifyContent:"center"}}>
                                    <span style={{fontSize:9,color:"#ef4444",fontWeight:700,letterSpacing:1}}>품절</span>
                                  </div>
                                : <div style={{height:"100%",width:`${pct}%`,background:barColor,borderRadius:4,
                                    minWidth:4,transition:"width 0.3s ease"}}/>
                              }
                            </div>
                            <div style={{
                              width:28, textAlign:"right", fontSize:12, fontWeight:700,
                              color: isEmpty ? "#ef4444" : isLow ? "#d97706" : "#111827",
                              flexShrink:0
                            }}>{isEmpty ? "0" : q}</div>
                          </div>
                        );
                      })}
                    </div>
                  ) : (
                    <div style={{fontSize:12,color:"#9ca3af",textAlign:"center",padding:"8px 0"}}>사이즈 정보 없음</div>
                  )}

                  {/* 액션 버튼 */}
                  <div style={{display:"flex",gap:5,marginTop:12,flexWrap:"wrap"}}>
                    <SBtn onClick={()=>onEdit(u)} color="#64748b">✏️ 수정</SBtn>
                    <SBtn onClick={()=>onIO({type:"uniform",item:u,mode:"in"})} color="#1d4ed8">입고</SBtn>
                    <SBtn onClick={()=>onIO({type:"uniform",item:u,mode:"out"})} color="#64748b">출고</SBtn>
                    <SBtn onClick={()=>onDel(u.id)} color="#fee2e2">🗑</SBtn>
                  </div>
                </div>
              );
            })}
          </div>
        ) : (

        /* ── 카드 뷰 (기본) ── */
        <div style={{display:"grid",gridTemplateColumns:"repeat(auto-fill,minmax(190px,1fr))",gap:12}}>
          {filtered.map(u => {
            const tot = Object.values(u.sizes||{}).reduce((a,v)=>a+Number(v||0),0);
            const low = Object.values(u.sizes||{}).some(v=>Number(v||0)>0&&Number(v||0)<=3);
            return (
              <div key={u.id} style={{background:"#ffffff",border:`1px solid ${tot===0?"#ef4444":low?"#d97706":"#ffffff"}`,borderRadius:10,overflow:"hidden"}}>
                <div style={{height:140,background:"#ffffff",display:"flex",alignItems:"center",justifyContent:"center",overflow:"hidden"}}>
                  {u.imgSrc ? <img src={u.imgSrc} style={{height:"100%",width:"100%",objectFit:"contain",padding:"8px"}} alt=""/> : <span style={{fontSize:36,color:"#ffffff"}}>👕</span>}
                </div>
                <div style={{padding:"10px 12px"}}>
                  <div style={{fontWeight:600,fontSize:13,marginBottom:2,overflow:"hidden",textOverflow:"ellipsis",whiteSpace:"nowrap"}}>{u.name}</div>
                  <div style={{fontSize:11,color:"#6b7280",marginBottom:6}}>{u.year}년도</div>
                  <div style={{display:"flex",justifyContent:"space-between",background:"#f3f4f6",borderRadius:5,padding:"5px 8px",marginBottom:8}}>
                    <span style={{fontSize:11,color:"#6b7280"}}>총 재고</span>
                    <span style={{fontWeight:700,color:tot===0?"#ef4444":low?"#d97706":"#059669"}}>{tot}벌</span>
                  </div>
                  <div style={{display:"flex",gap:4,flexWrap:"wrap"}}>
                    <SBtn onClick={()=>onEdit(u)} color="#64748b">✏️ 수정</SBtn>
                    <SBtn onClick={()=>onIO({type:"uniform",item:u,mode:"in"})} color="#1d4ed8">입고</SBtn>
                    <SBtn onClick={()=>onIO({type:"uniform",item:u,mode:"out"})} color="#64748b">출고</SBtn>
                    <SBtn onClick={()=>onDel(u.id)} color="#fee2e2">🗑</SBtn>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
function UniformModal({onClose,onSave,initial}){
  const isEdit = !!initial;
  const [name,setName]=useState(initial?.name||"");
  const [year,setYear]=useState(initial?.year||String(new Date().getFullYear()));
  const [imgSrc,setImg]=useState(initial?.imgSrc||null);
  const [sizes,setSizes]=useState(initial?.sizes||{});
  const [agencyPrice, setAgencyPrice] = useState(initial?.agencyPrice||"");  // 대리점가
  const [shopPrice,   setShopPrice]   = useState(initial?.shopPrice||"");    // 단체복가
  const [netPrice,    setNetPrice]    = useState(initial?.netPrice||"");     // 인터넷최저가
  const [friendPrice, setFriendPrice] = useState(initial?.friendPrice||""); // 도매가
  const [costPrice,   setCostPrice]   = useState(initial?.costPrice||"");   // 원가
  const [cs,setCS]=useState("");
  const [uploading,setUploading]=useState(false);
  const imgRef=useRef();
  const toggleSz=sz=>setSizes(p=>p[sz]!==undefined?(()=>{const n={...p};delete n[sz];return n;})():{...p,[sz]:0});
  const addCustom=()=>{if(cs.trim()&&sizes[cs.trim()]===undefined){setSizes(p=>({...p,[cs.trim()]:0}));setCS("");}};

  const handleImageFile = async (file) => {
    if(!file) return;
    setUploading(true);
    try {
      const url = await uploadImage(file, `uniforms/${gid()}_${file.name}`);
      setImg(url);
    } catch(e) { console.error(e); }
    setUploading(false);
  };

  return <Modal title={isEdit?"✏️ 유니폼 수정":"유니폼 등록"} onClose={onClose}>
    <input type="file" accept="image/*" ref={imgRef} style={{display:"none"}} onChange={e=>handleImageFile(e.target.files[0])} />
    <MFR label="유니폼명 *"><input style={GS.inp} value={name} onChange={e=>setName(e.target.value)} placeholder="예) y25-01 스카이웨이브 블루"/></MFR>
    <div style={GS.fGrid}>
      <MFR label="연도"><input style={GS.inp} value={year} onChange={e=>setYear(e.target.value)}/></MFR>
      <MFR label="이미지">
        <div style={{display:"flex",alignItems:"center",gap:8}}>
          <SBtn onClick={()=>imgRef.current.click()} color="#64748b" disabled={uploading}>
            {uploading?"⏳ 업로드 중...":"📂 선택"}
          </SBtn>
          {imgSrc&&<>
            <img src={imgSrc} style={{height:36,borderRadius:4}} alt=""/>
            <SBtn onClick={()=>setImg(null)} color="#fee2e2">✕</SBtn>
          </>}
        </div>
        {uploading&&<div style={{fontSize:11,color:"#d97706",marginTop:4}}>☁️ Firebase Storage에 업로드 중...</div>}
      </MFR>
    </div>
    {/* ── 단가 정보 ── */}
    <div style={{marginBottom:8}}>
      <div style={{fontSize:12,color:"#4b5563",fontWeight:600,marginBottom:6}}>💰 판매단가</div>
      <div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:6}}>
        <MFR label="대리점가 (원)">
          <input type="number" style={GS.inp} value={agencyPrice} onChange={e=>setAgencyPrice(e.target.value)} placeholder="예) 42000"/>
        </MFR>
        <MFR label="단체복가 (원)">
          <input type="number" style={GS.inp} value={shopPrice} onChange={e=>setShopPrice(e.target.value)} placeholder="예) 45000"/>
        </MFR>
        <MFR label="인터넷최저가 (원)">
          <input type="number" style={GS.inp} value={netPrice} onChange={e=>setNetPrice(e.target.value)} placeholder="예) 38000"/>
        </MFR>
        <MFR label="도매가 (원)">
          <input type="number" style={GS.inp} value={friendPrice} onChange={e=>setFriendPrice(e.target.value)} placeholder="예) 35000"/>
        </MFR>
      </div>
      <div style={{fontSize:10,color:"#6b7280",marginTop:3}}>단품 매출 등록 시 단가 유형을 선택해서 자동계산</div>
    </div>
    <div style={GS.fGrid}>
      <MFR label="원가 (원)">
        <input type="number" style={GS.inp} value={costPrice} onChange={e=>setCostPrice(e.target.value)} placeholder="예) 28000"/>
        <div style={{fontSize:10,color:"#6b7280",marginTop:3}}>원가 자동계산</div>
      </MFR>
    </div>
    <MFR label="사이즈 선택">
      <div style={{display:"flex",flexWrap:"wrap",gap:4,marginBottom:6}}>{SIZES.map(sz=><div key={sz} style={{...SI.chip,...(sizes[sz]!==undefined?SI.chipA:{})}} onClick={()=>toggleSz(sz)}>{sz}</div>)}</div>
      <div style={{display:"flex",gap:5}}><input style={{...GS.inp,flex:1}} placeholder="직접입력" value={cs} onChange={e=>setCS(e.target.value)} onKeyDown={e=>e.key==="Enter"&&addCustom()}/><SBtn onClick={addCustom} color="#64748b">추가</SBtn></div>
    </MFR>
    {Object.keys(sizes).length>0&&(
      <MFR label={isEdit?"사이즈별 수량 수정":"초기 수량"}>
        <div style={{display:"flex",flexWrap:"wrap",gap:5}}>
          {Object.entries(sizes).map(([sz,qty])=>(
            <div key={sz} style={{display:"flex",alignItems:"center",gap:4,background:"#ffffff",padding:"5px 8px",borderRadius:7,border:"1px solid #d9dde3"}}>
              <span style={{fontSize:12,color:"#4b5563",minWidth:32,fontWeight:600}}>{sz}</span>
              <button style={{width:24,height:24,borderRadius:5,background:"#f3f4f6",border:"1px solid #d9dde3",color:"#111827",cursor:"pointer",fontSize:14,lineHeight:1}} onClick={()=>setSizes(p=>({...p,[sz]:Math.max(0,Number(p[sz]||0)-1)}))}>−</button>
              <input type="number" min={0} style={{...GS.inp,width:52,padding:"2px 5px",fontSize:13,textAlign:"center"}} value={qty} onChange={e=>setSizes(p=>({...p,[sz]:Number(e.target.value)}))}/>
              <button style={{width:24,height:24,borderRadius:5,background:"#f3f4f6",border:"1px solid #d9dde3",color:"#111827",cursor:"pointer",fontSize:14,lineHeight:1}} onClick={()=>setSizes(p=>({...p,[sz]:Number(p[sz]||0)+1}))}>+</button>
              <button style={{width:20,height:20,borderRadius:4,background:"#fee2e2",border:"none",color:"#111827",cursor:"pointer",fontSize:10,marginLeft:2}} onClick={()=>setSizes(p=>{const n={...p};delete n[sz];return n;})}>✕</button>
            </div>
          ))}
        </div>
        <div style={{fontSize:11,color:"#6b7280",marginTop:6}}>
          총 재고: <span style={{color:"#111827",fontWeight:600}}>{Object.values(sizes).reduce((a,v)=>a+Number(v||0),0)}벌</span>
        </div>
      </MFR>
    )}
    <div style={GS.mBtns}>
      <SBtn onClick={()=>{if(!name.trim()||uploading)return;onSave({name,year,imgSrc,sizes,agencyPrice:Number(agencyPrice)||0,shopPrice:Number(shopPrice)||0,netPrice:Number(netPrice)||0,friendPrice:Number(friendPrice)||0,costPrice:Number(costPrice)||0});}} color={isEdit?"#059669":"#3b82f6"} full disabled={uploading}>
        {uploading?"⏳ 이미지 업로드 중...":(isEdit?"✅ 수정 완료":"등록")}
      </SBtn>
      <SBtn onClick={onClose} color="#64748b" full>취소</SBtn>
    </div>
  </Modal>;
}function EquipModal({onClose,onSave}){
  const [name,setName]=useState(""); const [cat,setCat]=useState("라켓"); const [stock,setStock]=useState(0); const [grip,setGrip]=useState(""); const [color,setColor]=useState(""); const [memo,setMemo]=useState("");
  return <Modal title="용품 등록" onClose={onClose}>
    <MFR label="카테고리"><div style={GS.chips}>{EQUIP_CATS.map(c=><div key={c} style={{...SI.chip,...(cat===c?SI.chipA:{})}} onClick={()=>setCat(c)}>{c}</div>)}</div></MFR>
    <MFR label="제품명 *"><input style={GS.inp} value={name} onChange={e=>setName(e.target.value)} placeholder="예) 테너지05 레드"/></MFR>
    {cat==="라켓"&&<MFR label="그립"><div style={GS.chips}>{["FL","ST","중펜","AN"].map(g=><div key={g} style={{...SI.chip,...(grip===g?SI.chipA:{})}} onClick={()=>setGrip(p=>p===g?"":g)}>{g}</div>)}</div></MFR>}
    <div style={GS.fGrid}>
      <MFR label="색상/규격"><input style={GS.inp} value={color} onChange={e=>setColor(e.target.value)} placeholder="레드, 블랙"/></MFR>
      <MFR label="초기 재고"><input type="number" style={GS.inp} min={0} value={stock} onChange={e=>setStock(e.target.value)}/></MFR>
    </div>
    <MFR label="메모"><input style={GS.inp} value={memo} onChange={e=>setMemo(e.target.value)}/></MFR>
    <div style={GS.mBtns}><SBtn onClick={()=>{if(!name.trim())return;onSave({name,category:cat,stock:Number(stock),grip,color,memo});}} color="#059669" full>등록</SBtn><SBtn onClick={onClose} color="#64748b" full>취소</SBtn></div>
  </Modal>;
}
function AgencyModal({onClose,onSave}){
  const [f,setF]=useState({name:"",agType:"대리점",phone:"",bizNo:"",address:"",manager:"",memo:""});
  const u=k=>e=>setF(p=>({...p,[k]:e.target.value}));
  return <Modal title="거래처 등록" onClose={onClose}>
    <div style={GS.fGrid}>
      <MFR label="거래처명 *"><input style={GS.inp} value={f.name} onChange={u("name")} placeholder="예) 서울스포츠대리점"/></MFR>
      <MFR label="유형">
        <select style={GS.inp} value={f.agType} onChange={u("agType")}>
          {["대리점","소매점","단체","기타"].map(t=><option key={t}>{t}</option>)}
        </select>
      </MFR>
      <MFR label="연락처"><input style={GS.inp} value={f.phone} onChange={u("phone")} placeholder="010-0000-0000"/></MFR>
      <MFR label="사업자번호"><input style={GS.inp} value={f.bizNo} onChange={u("bizNo")} placeholder="000-00-00000"/></MFR>
      <MFR label="담당자"><input style={GS.inp} value={f.manager} onChange={u("manager")}/></MFR>
    </div>
    <MFR label="주소"><input style={GS.inp} value={f.address} onChange={u("address")}/></MFR>
    <MFR label="메모"><input style={GS.inp} value={f.memo} onChange={u("memo")}/></MFR>
    <div style={GS.mBtns}><SBtn onClick={()=>{if(!f.name.trim())return;onSave(f);}} color="#8b5cf6" full>등록</SBtn><SBtn onClick={onClose} color="#64748b" full>취소</SBtn></div>
  </Modal>;
}
/* ═══════════════════════════════════════════════════════
   MULTI OUT MODAL — 다중 출고 처리
═══════════════════════════════════════════════════════ */
function MultiOutModal({initItem, uniforms, agencies, onClose, onSave}){
  const today = new Date().toISOString().slice(0,10);
  const [date,   setDate]   = useState(today);
  // ── 거래처 섹션 ──
  const [agMode, setAgMode] = useState("existing"); // "existing" | "new"
  const [agencyId, setAgId] = useState("");
  const [newAg, setNewAg]   = useState({name:"",agType:"대리점",phone:"",bizNo:""});
  // ── 직배(받는사람) 정보 — 거래처 저장 X ──
  const [rcpt, setRcpt] = useState({name:"",phone:"",address:""});
  const [showRcpt, setShowRcpt] = useState(false);
  const [payMethod, setPayMethod] = useState("미정");
  const [autoSale,  setAutoSale]  = useState(true);  // 출고 시 매출 자동 등록 여부
  // ── 출고 품목 목록 ──
  const firstSz = initItem ? Object.keys(initItem.sizes||{})[0]||"" : "";
  const [items, setItems] = useState(
    initItem ? [{lid:gid(), itemId:initItem.id, sizeKey:firstSz, qty:1, priceType:""}] : []
  );
  const [memo, setMemo] = useState("");
  const [err,  setErr]  = useState("");

  const addItem = () => {
    const first = uniforms[0];
    const sz = first ? Object.keys(first.sizes||{})[0]||"" : "";
    setItems(p=>[...p, {lid:gid(), itemId:first?.id||"", sizeKey:sz, qty:1, priceType:""}]);
  };
  const removeItem = lid => setItems(p=>p.filter(x=>x.lid!==lid));
  const updateItem = (lid,key,val) => setItems(p=>p.map(x=>x.lid===lid?{...x,[key]:val}:x));

  const getSizes = itemId => {
    const u = uniforms.find(u=>u.id===itemId);
    return Object.keys(u?.sizes||{});
  };
  const getStock = (itemId, sz) => {
    const u = uniforms.find(u=>u.id===itemId);
    return Number(u?.sizes?.[sz]||0);
  };

  const handleSave = () => {
    setErr("");
    if(items.length===0){ setErr("출고 품목을 1개 이상 추가하세요."); return; }
    for(const it of items){
      if(!it.itemId||!it.sizeKey){ setErr("품목과 사이즈를 모두 선택해주세요."); return; }
      if(!it.qty||Number(it.qty)<=0){ setErr("수량은 1 이상이어야 합니다."); return; }
      const stk = getStock(it.itemId, it.sizeKey);
      if(Number(it.qty)>stk){ setErr(`재고 부족: ${uniforms.find(u=>u.id===it.itemId)?.name||""} ${it.sizeKey} (현재 ${stk}벌)`); return; }
    }
    if(agMode==="new" && !newAg.name.trim()){ setErr("신규 거래처명을 입력하세요."); return; }
    onSave({
      items: items.map(x=>{
        const uni = uniforms.find(u=>u.id===x.itemId);
        const PKEYS = {대리점가:"agencyPrice",단체복가:"shopPrice",인터넷최저가:"netPrice",도매가:"friendPrice"};
        const pk    = PKEYS[x.priceType] || "";
        const unitSale = pk && uni ? Number(uni[pk]||0) : 0;
        const unitCost = uni ? Number(uni.costPrice||0) : 0;
        return {
          itemId: x.itemId, sizeKey: x.sizeKey, qty: Number(x.qty),
          priceType: x.priceType,
          sales: unitSale * Number(x.qty),
          cost:  unitCost * Number(x.qty),
          payMethod,
        };
      }),
      agencyId:  agMode==="existing" ? agencyId : "",
      newAgency: agMode==="new" ? newAg : null,
      recipient: showRcpt ? rcpt : null,
      autoSale,
      memo, date
    });
  };

  const rowSt = {display:"flex",gap:8,alignItems:"flex-start",background:"#ffffff",borderRadius:8,padding:"10px 12px",marginBottom:8,border:"1px solid #d9dde3"};
  const selSt = {...GS.inp, fontSize:13, padding:"8px 10px"};
  const numSt = {...GS.inp, fontSize:13, padding:"8px 10px", width:64, textAlign:"center"};
  const tabSt = act => ({padding:"6px 14px",borderRadius:7,fontSize:12,fontWeight:600,cursor:"pointer",border:"none",
    background:act?"#1d4ed8":"#ffffff",color:act?"#fff":"#4b5563"});

  return (
    <Modal title="📤 출고 처리" onClose={onClose} wide>
      {/* 날짜 */}
      <MFR label="날짜">
        <input type="date" style={GS.inp} value={date} onChange={e=>setDate(e.target.value)}/>
      </MFR>

      {/* 거래처 섹션 */}
      <div style={{marginBottom:14}}>
        <div style={{fontSize:12,color:"#4b5563",fontWeight:500,marginBottom:8}}>거래처</div>
        <div style={{display:"flex",gap:6,marginBottom:10}}>
          <button style={tabSt(agMode==="existing")} onClick={()=>setAgMode("existing")}>기존 거래처</button>
          <button style={tabSt(agMode==="new")} onClick={()=>setAgMode("new")}>+ 신규 등록</button>
          <button style={tabSt(agMode==="none")} onClick={()=>setAgMode("none")}>거래처 없음</button>
        </div>
        {agMode==="existing" && (
          <select style={GS.inp} value={agencyId} onChange={e=>setAgId(e.target.value)}>
            <option value="">— 선택 안 함 —</option>
            {agencies.map(a=>(
              <option key={a.id} value={a.id}>{a.name}{a.agType?` (${a.agType})`:""}</option>
            ))}
          </select>
        )}
        {agMode==="new" && (
          <div style={{background:"#ffffff",borderRadius:8,padding:"12px",border:"1px solid #e5e7eb"}}>
            <div style={{fontSize:11,color:"#6b7280",marginBottom:8}}>📋 신규 거래처 정보 — 저장 시 거래처 관리에 자동 등록</div>
            <div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:8}}>
              <MFR label="거래처명 *">
                <input style={GS.inp} value={newAg.name} onChange={e=>setNewAg(p=>({...p,name:e.target.value}))} placeholder="예) 서울스포츠"/>
              </MFR>
              <MFR label="유형">
                <select style={GS.inp} value={newAg.agType} onChange={e=>setNewAg(p=>({...p,agType:e.target.value}))}>
                  {["대리점","소매점","단체","기타"].map(t=><option key={t}>{t}</option>)}
                </select>
              </MFR>
              <MFR label="연락처">
                <input style={GS.inp} value={newAg.phone} onChange={e=>setNewAg(p=>({...p,phone:e.target.value}))} placeholder="010-0000-0000"/>
              </MFR>
              <MFR label="사업자번호">
                <input style={GS.inp} value={newAg.bizNo} onChange={e=>setNewAg(p=>({...p,bizNo:e.target.value}))} placeholder="000-00-00000"/>
              </MFR>
            </div>
          </div>
        )}
      </div>

      {/* 직배 받는사람 (선택) */}
      <div style={{marginBottom:14}}>
        <div style={{display:"flex",alignItems:"center",gap:8,marginBottom:6}}>
          <span style={{fontSize:12,color:"#4b5563",fontWeight:500}}>직배 배송 정보</span>
          <button onClick={()=>setShowRcpt(p=>!p)} style={{background:showRcpt?"rgba(59,130,246,0.2)":"#ffffff",border:"1px solid "+(showRcpt?"#3b82f6":"#d9dde3"),color:showRcpt?"#1d4ed8":"#6b7280",borderRadius:6,padding:"2px 9px",fontSize:11,cursor:"pointer"}}>
            {showRcpt?"▲ 접기":"▼ 펼치기"}
          </button>
          <span style={{fontSize:10,color:"#9ca3af"}}>(거래처 저장 안 됨)</span>
        </div>
        {showRcpt && (
          <div style={{background:"#ffffff",borderRadius:8,padding:"12px",border:"1px solid #e5e7eb"}}>
            <div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:8}}>
              <MFR label="받는사람 이름">
                <input style={GS.inp} value={rcpt.name} onChange={e=>setRcpt(p=>({...p,name:e.target.value}))} placeholder="홍길동"/>
              </MFR>
              <MFR label="받는사람 연락처">
                <input style={GS.inp} value={rcpt.phone} onChange={e=>setRcpt(p=>({...p,phone:e.target.value}))} placeholder="010-0000-0000"/>
              </MFR>
            </div>
            <MFR label="받는사람 주소">
              <input style={GS.inp} value={rcpt.address} onChange={e=>setRcpt(p=>({...p,address:e.target.value}))} placeholder="서울시 강남구 ..."/>
            </MFR>
          </div>
        )}
      </div>

      {/* 출고 품목 목록 */}
      <div style={{marginBottom:14}}>
        <div style={{display:"flex",alignItems:"center",justifyContent:"space-between",marginBottom:8}}>
          <span style={{fontSize:12,color:"#4b5563",fontWeight:500}}>출고 품목</span>
          <SBtn onClick={addItem} color="#a7f3d0">+ 품목 추가</SBtn>
        </div>

        {items.length===0 && (
          <div style={{textAlign:"center",color:"#9ca3af",fontSize:12,padding:"20px 0",border:"1px dashed #d9dde3",borderRadius:8}}>
            [+ 품목 추가] 버튼을 눌러 출고할 유니폼을 추가하세요
          </div>
        )}

        {items.map((it,idx)=>{
          const sizes = getSizes(it.itemId);
          const stk   = getStock(it.itemId, it.sizeKey);
          const over  = Number(it.qty) > stk;
          return (
            <div key={it.lid} style={{...rowSt, border:`1px solid ${over?"#ef4444":"#d9dde3"}`}}>
              <span style={{fontSize:11,color:"#6b7280",paddingTop:8,minWidth:18}}>{idx+1}</span>
              {/* 유니폼 선택 */}
              <div style={{flex:2}}>
                <div style={{fontSize:10,color:"#6b7280",marginBottom:3}}>유니폼</div>
                <select style={selSt} value={it.itemId}
                  onChange={e=>{
                    const szs = Object.keys(uniforms.find(u=>u.id===e.target.value)?.sizes||{});
                    updateItem(it.lid,"itemId",e.target.value);
                    updateItem(it.lid,"sizeKey",szs[0]||"");
                  }}>
                  {uniforms.map(u=><option key={u.id} value={u.id}>{u.name}</option>)}
                </select>
              </div>
              {/* 사이즈 선택 */}
              <div style={{flex:1}}>
                <div style={{fontSize:10,color:"#6b7280",marginBottom:3}}>사이즈</div>
                <select style={selSt} value={it.sizeKey} onChange={e=>updateItem(it.lid,"sizeKey",e.target.value)}>
                  {sizes.map(sz=>{
                    const s=getStock(it.itemId,sz);
                    return <option key={sz} value={sz}>{sz} ({s})</option>;
                  })}
                </select>
              </div>
              {/* 수량 */}
              <div>
                <div style={{fontSize:10,color:"#6b7280",marginBottom:3}}>수량</div>
                <div style={{display:"flex",alignItems:"center",gap:4}}>
                  <button style={{width:28,height:32,background:"#64748b",border:"none",color:"white",borderRadius:5,cursor:"pointer",fontSize:16}} onClick={()=>updateItem(it.lid,"qty",Math.max(1,Number(it.qty)-1))}>−</button>
                  <input type="number" style={{...numSt,border:`1px solid ${over?"#ef4444":"#d9dde3"}`}} value={it.qty} min={1}
                    onChange={e=>updateItem(it.lid,"qty",Math.max(1,Number(e.target.value)||1))}/>
                  <button style={{width:28,height:32,background:"#64748b",border:"none",color:"white",borderRadius:5,cursor:"pointer",fontSize:16}} onClick={()=>updateItem(it.lid,"qty",Number(it.qty)+1)}>+</button>
                </div>
                {over && <div style={{fontSize:9,color:"#ef4444",marginTop:2}}>재고 {stk}벌 초과</div>}
                {!over && stk>0 && <div style={{fontSize:9,color:"#9ca3af",marginTop:2}}>재고 {stk}벌</div>}
              </div>
              {/* 단가 유형 */}
              <div style={{minWidth:80}}>
                <div style={{fontSize:10,color:"#6b7280",marginBottom:3}}>단가</div>
                <select style={{...selSt,width:80}} value={it.priceType}
                  onChange={e=>updateItem(it.lid,"priceType",e.target.value)}>
                  <option value="">미입력</option>
                  {["대리점가","단체복가","인터넷최저가","도매가"].map(p=>{
                    const PKEYS={대리점가:"agencyPrice",단체복가:"shopPrice",인터넷최저가:"netPrice",도매가:"friendPrice"};
                    const uni=uniforms.find(u=>u.id===it.itemId);
                    const v=uni?Number(uni[PKEYS[p]]||0):0;
                    return <option key={p} value={p}>{p}{v>0?` ${v.toLocaleString()}`:" —"}</option>;
                  })}
                </select>
                {(()=>{
                  const PKEYS={대리점가:"agencyPrice",단체복가:"shopPrice",인터넷최저가:"netPrice",도매가:"friendPrice"};
                  const uni=uniforms.find(u=>u.id===it.itemId);
                  const pk=PKEYS[it.priceType];
                  const v=pk&&uni?Number(uni[pk]||0)*Number(it.qty):0;
                  return v>0?<div style={{fontSize:9,color:"#d97706",marginTop:2}}>{v.toLocaleString()}원</div>:null;
                })()}
              </div>
              {/* 삭제 */}
              <button onClick={()=>removeItem(it.lid)} style={{background:"#fee2e2",border:"none",color:"#111827",borderRadius:6,padding:"0 8px",height:32,cursor:"pointer",fontSize:14,alignSelf:"flex-end",marginBottom:0}}>✕</button>
            </div>
          );
        })}
        {/* 합계 */}
        {items.length>0 && (()=>{
          const totalQty  = items.reduce((a,x)=>a+Number(x.qty||0),0);
          const PKEYS={대리점가:"agencyPrice",단체복가:"shopPrice",인터넷최저가:"netPrice",도매가:"friendPrice"};
          const totalAmt  = items.reduce((a,x)=>{
            const uni=uniforms.find(u=>u.id===x.itemId);
            const pk=PKEYS[x.priceType];
            return a+(pk&&uni?Number(uni[pk]||0)*Number(x.qty||0):0);
          },0);
          return (
            <div style={{display:"flex",justifyContent:"flex-end",gap:12,fontSize:12,color:"#4b5563",marginTop:4}}>
              <span>총 {items.length}종 {totalQty}벌</span>
              {totalAmt>0&&<span style={{color:"#d97706",fontWeight:600}}>예상 매출 {totalAmt.toLocaleString()}원</span>}
            </div>
          );
        })()}
      </div>

      {/* 결제수단 */}
      <div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:10,marginBottom:4}}>
        <MFR label="결제수단">
          <select style={GS.inp} value={payMethod} onChange={e=>setPayMethod(e.target.value)}>
            {["미정","계좌이체","카드","현금","기타"].map(m=><option key={m}>{m}</option>)}
          </select>
        </MFR>
        <MFR label="매출 자동 등록">
          <div style={{display:"flex",alignItems:"center",gap:8,height:42}}>
            <button onClick={()=>setAutoSale(p=>!p)} style={{
              width:42,height:24,borderRadius:12,border:"none",cursor:"pointer",
              background:autoSale?"#059669":"#64748b",position:"relative",transition:"background .2s"
            }}>
              <span style={{position:"absolute",top:2,left:autoSale?18:2,width:20,height:20,borderRadius:"50%",background:"white",transition:"left .2s"}}/>
            </button>
            <span style={{fontSize:12,color:autoSale?"#047857":"#6b7280"}}>{autoSale?"자동 등록":"수동 등록"}</span>
          </div>
        </MFR>
      </div>
      {/* 메모 */}
      <MFR label="메모">
        <input style={GS.inp} value={memo} onChange={e=>setMemo(e.target.value)} placeholder="특이사항 (선택)"/>
      </MFR>

      {/* 에러 */}
      {err && <div style={{color:"#dc2626",fontSize:12,marginBottom:8,padding:"6px 10px",background:"rgba(239,68,68,0.1)",borderRadius:6}}>⚠️ {err}</div>}

      <div style={GS.mBtns}>
        <SBtn onClick={handleSave} color="#ef4444" full>📤 출고 처리</SBtn>
        <SBtn onClick={onClose} color="#64748b" full>취소</SBtn>
      </div>
    </Modal>
  );
}

function IOModal({modal,agencies,onClose,onSave}){
  const {type,item,mode}=modal;
  const PRICE_KEYS = type==="uniform"
    ? [{k:"agencyPrice",l:"대리점가"},{k:"shopPrice",l:"단체복가"},{k:"netPrice",l:"인터넷최저가"},{k:"friendPrice",l:"도매가"}]
    : [];
  const PAY_METHODS = ["계좌이체","카드","현금","무통장","미정"];
  const [sizeKey,  setSK]   = useState(type==="uniform"?Object.keys(item.sizes||{})[0]||"":" ");
  const [qty,      setQty]  = useState(1);
  const [agencyId, setAg]   = useState("");
  const [priceType,setPT]   = useState(PRICE_KEYS[0]?.l||"");
  const [payMethod,setPM]   = useState("미정");
  const [memo,     setMemo] = useState("");
  const [date,     setDate] = useState(td());

  const selPK  = PRICE_KEYS.find(p=>p.l===priceType)?.k||"";
  const unitP  = selPK ? Number(item[selPK]||0) : 0;
  const totalP = unitP * Number(qty||0);
  const unitC  = Number(item.costPrice||0);
  const totalC = unitC * Number(qty||0);
  const mc = mode==="in"?"#3b82f6":"#dc2626";
  const stock = type==="uniform" ? (item.sizes?.[sizeKey]||0) : (item.stock||0);

  return <Modal title={`${item.name} — ${mode==="in"?"📥 입고":"📤 출고"}`} onClose={onClose}>
    <div style={{background:"#ffffff",border:"1px solid #e5e7eb",borderRadius:8,padding:"8px 12px",marginBottom:12,fontSize:12}}>
      <span style={{color:"#6b7280"}}>현재 재고: </span>
      <b style={{color:stock<=5?"#ef4444":"#111827"}}>{stock}{type==="uniform"?"벌":"개"}</b>
      {type==="uniform"&&sizeKey&&<span style={{color:"#6b7280",marginLeft:6}}>({sizeKey})</span>}
    </div>
    <MFR label="날짜"><input type="date" style={GS.inp} value={date} onChange={e=>setDate(e.target.value)}/></MFR>
    {type==="uniform"&&<MFR label="사이즈"><div style={GS.chips}>{Object.keys(item.sizes||{}).map(sz=><div key={sz} style={{...SI.chip,...(sizeKey===sz?SI.chipA:{})}} onClick={()=>setSK(sz)}>{sz} <span style={{color:"#6b7280",fontSize:10}}>({item.sizes[sz]})</span></div>)}</div></MFR>}
    <MFR label="수량"><div style={{display:"flex",alignItems:"center",gap:8}}><button style={{width:34,height:34,borderRadius:7,background:"#ffffff",border:"1px solid #d9dde3",color:"#111827",cursor:"pointer",fontSize:16}} onClick={()=>setQty(p=>Math.max(1,Number(p)-1))}>−</button><input type="number" style={{...GS.inp,width:70,textAlign:"center",fontSize:18,fontWeight:700}} min={1} value={qty} onChange={e=>setQty(e.target.value)}/><button style={{width:34,height:34,borderRadius:7,background:"#ffffff",border:"1px solid #d9dde3",color:"#111827",cursor:"pointer",fontSize:16}} onClick={()=>setQty(p=>Number(p)+1)}>+</button></div></MFR>
    {mode==="out"&&<>
      <MFR label="거래처">
        <select style={GS.inp} value={agencyId} onChange={e=>setAg(e.target.value)}>
          <option value="">— 선택 안 함 —</option>
          {agencies.map(a=><option key={a.id} value={a.id}>{a.name}</option>)}
        </select>
      </MFR>
      {type==="uniform"&&PRICE_KEYS.length>0&&<MFR label="단가 기준">
        <div style={GS.chips}>
          {PRICE_KEYS.map(p=><div key={p.k} style={{...SI.chip,...(priceType===p.l?SI.chipA:{})}} onClick={()=>setPT(p.l)}>
            {p.l}{Number(item[p.k]||0)>0&&<span style={{color:priceType===p.l?"#bfdbfe":"#6b7280",fontSize:10,marginLeft:3}}>({won(item[p.k])})</span>}
          </div>)}
          <div style={{...SI.chip,...(priceType===""?SI.chipA:{})}} onClick={()=>setPT("")}>입력없음</div>
        </div>
        {totalP>0&&<div style={{marginTop:6,fontSize:12,color:"#d97706",fontWeight:600}}>예상 매출: {won(totalP)} (원가: {won(totalC)} / 순이익: {won(totalP-totalC)})</div>}
      </MFR>}
      <MFR label="결제 수단"><div style={GS.chips}>{PAY_METHODS.map(m=><div key={m} style={{...SI.chip,...(payMethod===m?SI.chipA:{})}} onClick={()=>setPM(m)}>{m}</div>)}</div></MFR>
    </>}
    <MFR label="메모"><input style={GS.inp} value={memo} onChange={e=>setMemo(e.target.value)} placeholder="특이사항"/></MFR>
    <div style={GS.mBtns}><SBtn onClick={()=>onSave({type,itemId:item.id,mode,qty:Number(qty),sizeKey,agencyId,priceType,payMethod,memo,date})} color={mc} full>{mode==="in"?"📥 입고":"📤 출고"} 처리</SBtn><SBtn onClick={onClose} color="#64748b" full>취소</SBtn></div>
  </Modal>;
}

function CSVImportModal({ modal, uniforms, equips, onClose, onSaveUniforms, onSaveEquips }) {
  const { rows, filename } = modal;
  const keys = Object.keys(rows[0] || {});

  // 타입 자동 감지
  const isUniform = keys.some(k => ["유니폼명","이름","name"].includes(k));
  const [type, setType] = useState(isUniform ? "uniform" : "equip");

  // 유니폼 파싱
  const parsedUniforms = useMemo(() => {
    if(type !== "uniform") return [];
    return rows.map(row => {
      const name = row["유니폼명"] || row["이름"] || row["name"] || "";
      const year = row["연도"] || row["year"] || String(new Date().getFullYear());
      // 단가 컬럼 파싱
      const parsePrice = v => Number(String(v||"").replace(/,/g,"").trim()) || 0;
      const PRICE_META = ["유니폼명","이름","name","연도","year","대리점가","단체복가","인터넷최저가","도매가","원가","매입단가","agencyPrice","shopPrice","netPrice","friendPrice","costPrice"];
      const agencyPrice  = parsePrice(row["대리점가"]  || row["agencyPrice"]);
      const shopPrice    = parsePrice(row["단체복가"]  || row["shopPrice"]);
      const netPrice     = parsePrice(row["인터넷최저가"]|| row["netPrice"]);
      const friendPrice  = parsePrice(row["도매가"]    || row["friendPrice"]);
      const costPrice    = parsePrice(row["원가"]     || row["매입단가"]  || row["costPrice"]);
      const sizeKeys = Object.keys(row).filter(k => !PRICE_META.includes(k));
      const sizes = {};
      sizeKeys.forEach(sz => {
        const v = Number(row[sz]);
        if(!isNaN(v) && v > 0) sizes[sz] = v;
      });
      return { id: gid(), name, year, imgSrc: null, sizes, agencyPrice, shopPrice, netPrice, friendPrice, costPrice };
    }).filter(u => u.name);
  }, [rows, type]);

  // 용품 파싱
  const parsedEquips = useMemo(() => {
    if(type !== "equip") return [];
    return rows.map(row => ({
      id: gid(),
      category: row["카테고리"] || "기타용품",
      name: row["제품명"] || row["이름"] || row["name"] || "",
      color: row["색상/규격"] || row["색상"] || "",
      grip: row["그립"] || "",
      stock: Number(row["재고수량"] || row["재고"] || row["stock"] || 0),
      memo: row["메모"] || "",
    })).filter(e => e.name);
  }, [rows, type]);

  const preview = type === "uniform" ? parsedUniforms : parsedEquips;
  const dupUniforms = parsedUniforms.filter(p => uniforms.some(u => u.name === p.name));
  const dupEquips   = parsedEquips.filter(p => equips.some(e => e.name === p.name));
  const dups = type === "uniform" ? dupUniforms : dupEquips;

  return (
    <Modal title="📊 구글시트 CSV 가져오기" onClose={onClose} wide>
      {/* 파일명 */}
      <div style={{background:"#ffffff",borderRadius:8,padding:"8px 12px",marginBottom:12,fontSize:12,color:"#4b5563"}}>
        📄 {filename} · {rows.length}행 감지
      </div>

      {/* 타입 선택 */}
      <MFR label="가져올 종류">
        <div style={GS.chips}>
          <Chip active={type==="uniform"} onClick={()=>setType("uniform")}>👕 유니폼</Chip>
          <Chip active={type==="equip"}   onClick={()=>setType("equip")}>🏓 용품</Chip>
        </div>
      </MFR>

      {/* 중복 경고 */}
      {dups.length > 0 && (
        <div style={{background:"rgba(245,158,11,0.1)",border:"1px solid #d97706",borderRadius:8,padding:"8px 12px",marginBottom:10,fontSize:12,color:"#92400e"}}>
          ⚠️ 이미 등록된 항목 {dups.length}개: {dups.map(d=>d.name).join(", ")} — 중복 추가됩니다
        </div>
      )}

      {/* 미리보기 */}
      <MFR label={`미리보기 (${preview.length}개)`}>
        <div style={{maxHeight:260,overflowY:"auto",display:"flex",flexDirection:"column",gap:6}}>
          {preview.length === 0 && (
            <div style={{color:"#ef4444",fontSize:12,padding:8}}>⚠️ 파싱된 데이터가 없습니다. 템플릿 형식을 확인해주세요.</div>
          )}
          {type === "uniform" && parsedUniforms.map((u,i) => (
            <div key={i} style={{background:"#ffffff",borderRadius:8,padding:"8px 12px"}}>
              <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:4}}>
                <div>
                  <div style={{fontWeight:600,fontSize:13}}>{u.name}</div>
                  <div style={{fontSize:11,color:"#6b7280",marginTop:2}}>{u.year}년도</div>
                </div>
                <div style={{display:"flex",flexWrap:"wrap",gap:4,justifyContent:"flex-end",maxWidth:"55%"}}>
                  {Object.entries(u.sizes).map(([sz,v])=>(
                    <span key={sz} style={{background:"#f3f4f6",border:"1px solid #d9dde3",borderRadius:4,padding:"1px 6px",fontSize:10,color:"#4b5563"}}>{sz}:{v}</span>
                  ))}
                  {Object.keys(u.sizes).length === 0 && <span style={{fontSize:11,color:"#9ca3af"}}>수량 없음</span>}
                </div>
              </div>
              {/* 단가 정보 표시 */}
              {(u.agencyPrice>0||u.shopPrice>0||u.netPrice>0||u.friendPrice>0||u.costPrice>0)&&(
                <div style={{display:"flex",flexWrap:"wrap",gap:4,paddingTop:4,borderTop:"1px solid #d9dde3"}}>
                  {u.agencyPrice>0&&<span style={{fontSize:10,background:"rgba(59,130,246,0.15)",border:"1px solid #3b82f6",borderRadius:4,padding:"1px 6px",color:"#1d4ed8"}}>대리점 {u.agencyPrice.toLocaleString()}원</span>}
                  {u.shopPrice>0&&<span style={{fontSize:10,background:"rgba(245,158,11,0.15)",border:"1px solid #d97706",borderRadius:4,padding:"1px 6px",color:"#92400e"}}>단체복 {u.shopPrice.toLocaleString()}원</span>}
                  {u.netPrice>0&&<span style={{fontSize:10,background:"rgba(16,185,129,0.15)",border:"1px solid #059669",borderRadius:4,padding:"1px 6px",color:"#047857"}}>인터넷 {u.netPrice.toLocaleString()}원</span>}
                  {u.friendPrice>0&&<span style={{fontSize:10,background:"rgba(139,92,246,0.15)",border:"1px solid #8b5cf6",borderRadius:4,padding:"1px 6px",color:"#6d28d9"}}>도매 {u.friendPrice.toLocaleString()}원</span>}
                  {u.costPrice>0&&<span style={{fontSize:10,background:"rgba(100,116,139,0.15)",border:"1px solid #9ca3af",borderRadius:4,padding:"1px 6px",color:"#4b5563"}}>원가 {u.costPrice.toLocaleString()}원</span>}
                </div>
              )}
            </div>
          ))}
          {type === "equip" && parsedEquips.map((e,i) => (
            <div key={i} style={{background:"#ffffff",borderRadius:8,padding:"8px 12px",display:"flex",justifyContent:"space-between",alignItems:"center"}}>
              <div>
                <span style={{background:"#64748b",color:"#4b5563",padding:"1px 6px",borderRadius:4,fontSize:10,marginRight:6}}>{e.category}</span>
                <span style={{fontWeight:600,fontSize:13}}>{e.name}</span>
                {e.color && <span style={{fontSize:11,color:"#6b7280",marginLeft:6}}>{e.color}</span>}
              </div>
              <span style={{fontWeight:700,color:e.stock>0?"#059669":"#ef4444",fontSize:13}}>{e.stock}개</span>
            </div>
          ))}
        </div>
      </MFR>

      <div style={GS.mBtns}>
        <SBtn onClick={()=>{ if(type==="uniform") onSaveUniforms(parsedUniforms); else onSaveEquips(parsedEquips); }}
          color="#3b82f6" full disabled={preview.length===0}>
          ✅ {preview.length}개 가져오기
        </SBtn>
        <SBtn onClick={onClose} color="#64748b" full>취소</SBtn>
      </div>
    </Modal>
  );
}

/* ═══════════════════════════════════════════════════════
   MODULE 3 — SALES
═══════════════════════════════════════════════════════ */
function SalesPage({db}){
  const {uSales,eSales,agencies=[],customers=[],invHist=[],templates,sus,ses,toast_,groupOrders,uniforms}=db;
  const TAB_KEY = "salesPage_tab";
  const [tab,setTab]=useState(()=>{
    try{ const t=sessionStorage.getItem(TAB_KEY); return t||"dashboard"; }catch{ return "dashboard"; }
  });
  // 탭 변경 시 sessionStorage에 저장
  const setTabSaved = t => { setTab(t); try{ sessionStorage.setItem(TAB_KEY,t); }catch{} };
  const [addMod,setAdd]=useState(null);
  const [editMod,setEdit]=useState(null);
  const [msgMod,setMsg]=useState(null);

  const addSale=async(type,d)=>{ if(type==="uniform"){const n=[{...d,id:gid()},...uSales];await sus(n);}else{const n=[{...d,id:gid()},...eSales];await ses(n);} toast_("매출 등록!"); };
  const updSale=async(type,upd)=>{ if(type==="uniform"){await sus(uSales.map(s=>s.id===upd.id?upd:s));}else{await ses(eSales.map(s=>s.id===upd.id?upd:s));} toast_("수정!"); };
  const delSale=async(type,id)=>{ if(type==="uniform"){await sus(uSales.filter(s=>s.id!==id));}else{await ses(eSales.filter(s=>s.id!==id));} toast_("삭제"); };
  const togPaid=async(type,id)=>{ if(type==="uniform"){await sus(uSales.map(s=>s.id===id?{...s,paid:!s.paid}:s));}else{await ses(eSales.map(s=>s.id===id?{...s,paid:!s.paid}:s));} };

  const allSales=[...uSales,...eSales];
  const unpaidTotal=allSales.filter(s=>!s.paid).reduce((a,s)=>a+Number(s.sales||0),0);

  const exportSales = () => {
    exportCSV(`매출_${td()}.csv`,
      ["날짜","구분","거래처","상품명","매출","원가","순이익","결제수단","입금"],
      allSales.map(s=>[s.date,s.type==="uniform"?"유니폼":"용품",s.customer||"-",s.itemName||"-",s.sales||0,s.cost||0,(s.sales||0)-(s.cost||0),s.payMethod||"-",s.paid?"완료":"미수금"])
    );
    toast_("엑셀 파일 저장!");
  };

  // ── 이전 출고 내역 → 매출로 마이그레이션 ──
  const migrateOutHistory = async () => {
    const outHist = invHist.filter(h => h.mode==="out");
    if(!outHist.length){ toast_("마이그레이션할 출고 내역이 없습니다", false); return; }
    const existIds = new Set(uSales.map(s=>s.id));

    // ── 거래처 유형 → 단가 필드 자동 선택 ──
    // 대리점 → agencyPrice, 동호회/학교/기관/단체 → shopPrice, 개인/지인 → friendPrice, 나머지 → shopPrice
    const AG_PRICE_MAP = {
      "대리점":   "agencyPrice",
      "소매점":   "agencyPrice",
      "동호회":   "shopPrice",
      "학교/기관":"shopPrice",
      "단체":     "shopPrice",
      "개인":     "friendPrice",
      "기타":     "shopPrice",
    };
    const PRICE_LABEL_MAP = {
      "agencyPrice":"대리점가","shopPrice":"단체복가",
      "netPrice":"인터넷최저가","friendPrice":"도매가",
    };

    const newEntries = outHist
      .filter(h => !existIds.has("mig_"+h.id))
      .map(h => {
        // 재고에서 유니폼 정보 조회
        const uItem = uniforms.find(u => u.id===h.itemId || u.name===h.itemName);
        // 거래처 정보로 agType 조회
        const ag = agencies.find(a => a.id===h.agencyId);
        const agType = ag?.agType || ag?.type || "";
        // agType에 따라 단가 필드 결정
        const priceKey = AG_PRICE_MAP[agType] || "shopPrice";
        const priceLabel = PRICE_LABEL_MAP[priceKey] || "단체복가";
        const n = Number(h.qty||0);
        const unitSale = uItem ? Number(uItem[priceKey]||0) : 0;
        const unitCost = uItem ? Number(uItem.costPrice||0) : 0;

        return {
          id: "mig_"+h.id,
          source: "출고",
          date: h.date||td(),
          customer: h.agencyName||"거래처 없음",
          agencyId: h.agencyId||"",
          orderType: h.type==="uniform"?"단품판매":"용품판매",
          itemName: h.itemName||"",
          sizeKey: h.sizeKey||"",
          qty: n,
          detail: `${h.itemName||""}${h.sizeKey?" "+h.sizeKey:""} ${n}${h.type==="uniform"?"벌":"개"}`,
          sales: unitSale * n,
          cost:  unitCost * n,
          priceType: unitSale>0 ? priceLabel : "",
          payMethod: "미정",
          paid: false, tracking: "", memo: h.memo||"",
          isDelivery: false,
        };
      });

    if(!newEntries.length){ toast_("이미 모두 마이그레이션됨", false); return; }

    const withPrice = newEntries.filter(e=>e.sales>0).length;
    await sus([...newEntries, ...uSales]);
    toast_(`📥 출고이력 ${newEntries.length}건 가져오기 완료${withPrice>0?" · "+withPrice+"건 금액 자동 계산":""}`);
  };

  return(
    <div>
      <div style={{display:"flex",gap:8,marginBottom:12,flexWrap:"wrap",alignItems:"center"}}>
        <SBtn onClick={()=>setAdd("uniform")} color="#d97706">+ 유니폼 매출</SBtn>
        <SBtn onClick={()=>setAdd("equip")} color="#059669">+ 용품 매출</SBtn>
        <SBtn onClick={()=>setMsg(true)} color="#6366f1">💬 문자 발송</SBtn>
        <SBtn onClick={exportSales} color="#0f766e">📊 엑셀 내보내기</SBtn>
        {invHist.filter(h=>h.mode==="out").length>0&&uSales.filter(s=>s.id?.startsWith("mig_")).length<invHist.filter(h=>h.mode==="out").length&&<SBtn onClick={migrateOutHistory} color="#7c3aed">📥 출고이력 가져오기</SBtn>}
        <div style={{marginLeft:"auto",display:"flex",gap:8}}>
          <StatBadge label="미수금" val={won(unpaidTotal)} color={unpaidTotal>0?"#ef4444":"#059669"}/>
        </div>
      </div>
      <div style={{display:"flex",gap:6,marginBottom:14}}>
        {(()=>{
          const uCnt=uSales.length, eCnt=eSales.length;
          const gCnt=uSales.filter(s=>s.orderType==="단체복 등판 제작"||s.source==="단체복주문").length;
          const dCnt=uSales.filter(s=>s.isDelivery||s.recipient?.name).length;
          const upCnt=[...uSales,...eSales].filter(s=>!s.paid).length;
          const counts={dashboard:"",uniform:uCnt>0?` (${uCnt})`:"",equip:eCnt>0?` (${eCnt})`:"",groupsale:gCnt>0?` (${gCnt})`:"",delivery:dCnt>0?` (${dCnt})`:"",unpaid:upCnt>0?` (${upCnt})`:""};
          return [["dashboard","📈 대시보드"],["uniform","👕 유니폼"],["equip","🏓 용품"],["groupsale","🏆 단체복"],["delivery","🚚 직배"],["unpaid","⚠️ 미수금"]].map(([k,l])=>(
            <div key={k} style={{padding:"7px 14px",borderRadius:8,background:tab===k?"#ffffff":"transparent",border:tab===k?"1px solid #d97706":(k==="unpaid"&&upCnt>0?"1px solid #ef4444":"1px solid #d9dde3"),color:tab===k?"#111827":(k==="unpaid"&&upCnt>0?"#b91c1c":"#6b7280"),cursor:"pointer",fontSize:12,fontWeight:500,position:"relative"}} onClick={()=>setTabSaved(k)}>
              {l}{counts[k]&&<span style={{fontSize:10,opacity:0.8}}>{counts[k]}</span>}
            </div>
          ));
        })()}
      </div>
      {tab==="dashboard"&&<SalesDashboard uSales={uSales} eSales={eSales} groupOrders={groupOrders||[]}/>}
      {tab==="uniform"&&<SalesTable type="uniform" sales={uSales} onEdit={r=>setEdit({type:"uniform",data:r})} onDel={id=>delSale("uniform",id)} onToggle={id=>togPaid("uniform",id)}/>}
      {tab==="equip"&&<SalesTable type="equip" sales={eSales} onEdit={r=>setEdit({type:"equip",data:r})} onDel={id=>delSale("equip",id)} onToggle={id=>togPaid("equip",id)}/>}
      {tab==="groupsale"&&<GroupSaleTab uSales={uSales} onToggle={togPaid} onEdit={r=>setEdit({type:"uniform",data:r})} onDel={id=>delSale("uniform",id)}/>}
      {tab==="delivery"&&<DeliveryTab uSales={uSales} onToggle={togPaid} onEdit={r=>setEdit({type:"uniform",data:r})} onDel={id=>delSale("uniform",id)}/>}
      {tab==="unpaid"&&<UnpaidTab uSales={uSales} eSales={eSales} onToggle={togPaid}/>}
      {addMod&&<SaleMod type={addMod} uniforms={uniforms||[]} agencies={agencies} onClose={()=>setAdd(null)} onSave={d=>{addSale(addMod,d);setAdd(null);}}/>}
      {editMod&&<SaleMod type={editMod.type} uniforms={uniforms||[]} agencies={agencies} initial={editMod.data} onClose={()=>setEdit(null)} onSave={d=>{updSale(editMod.type,{...editMod.data,...d});setEdit(null);}}/>}
      {msgMod&&<SendMsgModal targets={customers} templates={templates} onClose={()=>setMsg(null)}/>}
    </div>
  );
}
function SalesDashboard({uSales,eSales,groupOrders}){
  const [yr,setYr]=useState(new Date().getFullYear());
  const [rankTab,setRankTab]=useState("year"); // year | month
  const [rankMo,setRankMo]=useState(new Date().getMonth()+1);
  const all=[...uSales,...eSales];
  const mData=MONTHS.map((m,i)=>{
    const mo=String(i+1).padStart(2,"0");
    const rows=all.filter(s=>s.date?.startsWith(`${yr}-${mo}`));
    const uRows=uSales.filter(s=>s.date?.startsWith(`${yr}-${mo}`));
    const eRows=eSales.filter(s=>s.date?.startsWith(`${yr}-${mo}`));
    const sales=rows.reduce((a,s)=>a+Number(s.sales||0),0);
    const cost=rows.reduce((a,s)=>a+Number(s.cost||0),0);
    return{name:m,매출:sales,순이익:sales-cost,유니폼:uRows.reduce((a,s)=>a+Number(s.sales||0),0),용품:eRows.reduce((a,s)=>a+Number(s.sales||0),0)};
  });
  const totSales=mData.reduce((a,m)=>a+m.매출,0);
  const totProfit=mData.reduce((a,m)=>a+m.순이익,0);
  const years=[...new Set(all.map(s=>s.date?.slice(0,4)).filter(Boolean))].sort((a,b)=>b-a);
  if(!years.includes(String(yr)))years.unshift(String(yr));

  // ── 인기 유니폼 랭킹 계산 ──
  // 소스: uSales(매출) + groupOrders(주문수량) 합산
  const calcRanking = (filterFn) => {
    const map = {};
    // 매출 데이터
    uSales.filter(filterFn).forEach(s => {
      const name = s.itemName || s.detail || "기타";
      if(!map[name]) map[name] = { name, salesCnt:0, salesAmt:0, orderQty:0 };
      map[name].salesCnt += 1;
      map[name].salesAmt += Number(s.sales||0);
    });
    // 단체복 주문 데이터
    (groupOrders||[]).filter(o=>o.status==="arrived").filter(filterFn2(filterFn)).forEach(o => {
      const name = o.uniformName || "기타";
      if(!map[name]) map[name] = { name, salesCnt:0, salesAmt:0, orderQty:0 };
      map[name].orderQty += Number(o.qty||0);
    });
    return Object.values(map).sort((a,b)=>(b.salesAmt+b.orderQty*1000)-(a.salesAmt+a.orderQty*1000));
  };

  // groupOrders용 필터 변환
  const filterFn2 = (fn) => (o) => {
    const d = o.arrivedAt || o.createdAt || "";
    const fakeS = { date: d };
    return fn(fakeS);
  };

  const yearFilter  = s => s.date?.startsWith(String(yr));
  const monthFilter = s => s.date?.startsWith(`${yr}-${String(rankMo).padStart(2,"0")}`);
  const ranking = calcRanking(rankTab==="year" ? yearFilter : monthFilter);

  // 메달 색상
  const medalColors = ["#d97706","#4b5563","#b45309","#3b82f6","#6b7280"];
  const medalEmoji  = ["🥇","🥈","🥉","4위","5위"];

  return(
    <div>
      <div style={{display:"flex",gap:8,marginBottom:14,flexWrap:"wrap",alignItems:"center"}}>
        {years.map(y=><div key={y} style={{padding:"5px 12px",borderRadius:20,background:String(yr)===y?"#fef3c7":"#ffffff",border:String(yr)===y?"1px solid #d97706":"1px solid #d9dde3",color:String(yr)===y?"#92400e":"#4b5563",cursor:"pointer",fontSize:12}} onClick={()=>setYr(Number(y))}>{y}년</div>)}
        <div style={{marginLeft:"auto",display:"flex",gap:8}}>
          <SumPill label="연 매출" val={won(totSales)} color="#d97706"/>
          <SumPill label="연 순이익" val={won(totProfit)} color="#059669"/>
        </div>
      </div>

      {/* ── 🏆 인기 유니폼 랭킹 ── */}
      <div style={{background:"#ffffff",border:"1px solid #e5e7eb",borderRadius:12,padding:"16px 18px",marginBottom:14}}>
        <div style={{display:"flex",alignItems:"center",justifyContent:"space-between",marginBottom:12,flexWrap:"wrap",gap:8}}>
          <div style={{fontSize:13,fontWeight:600,color:"#111827"}}>🏆 인기 유니폼 랭킹</div>
          <div style={{display:"flex",gap:6,alignItems:"center",flexWrap:"wrap"}}>
            <div style={{display:"flex",gap:0,border:"1px solid #d9dde3",borderRadius:8,overflow:"hidden"}}>
              <div onClick={()=>setRankTab("year")} style={{padding:"5px 14px",fontSize:11,cursor:"pointer",
                background:rankTab==="year"?"#dbeafe":"transparent",
                color:rankTab==="year"?"#1d4ed8":"#6b7280",fontWeight:rankTab==="year"?600:400}}>연간</div>
              <div onClick={()=>setRankTab("month")} style={{padding:"5px 14px",fontSize:11,cursor:"pointer",
                background:rankTab==="month"?"#dbeafe":"transparent",
                color:rankTab==="month"?"#1d4ed8":"#6b7280",fontWeight:rankTab==="month"?600:400}}>월간</div>
            </div>
            {rankTab==="month" && (
              <select value={rankMo} onChange={e=>setRankMo(Number(e.target.value))}
                style={{...GS.sSel,padding:"4px 8px",fontSize:11}}>
                {MONTHS.map((m,i)=><option key={i} value={i+1}>{m}</option>)}
              </select>
            )}
          </div>
        </div>

        {ranking.length === 0
          ? <div style={{textAlign:"center",padding:"24px 0",color:"#9ca3af",fontSize:13}}>
              📊 {rankTab==="year"?`${yr}년`:`${yr}년 ${rankMo}월`} 매출 데이터가 없습니다
            </div>
          : <div style={{display:"flex",flexDirection:"column",gap:8}}>
              {ranking.slice(0,10).map((item,i)=>{
                const maxScore = (ranking[0]?.salesAmt||0) + (ranking[0]?.orderQty||0)*1000 || 1;
                const score    = item.salesAmt + item.orderQty*1000;
                const pct      = Math.round((score/maxScore)*100);
                const color    = medalColors[i] || "#d9dde3";
                return (
                  <div key={item.name} style={{display:"flex",alignItems:"center",gap:10}}>
                    {/* 순위 */}
                    <div style={{width:32,textAlign:"center",fontSize:i<3?18:12,fontWeight:700,
                      color:medalColors[i]||"#6b7280",flexShrink:0}}>
                      {medalEmoji[i]||`${i+1}위`}
                    </div>
                    {/* 이름 + 바 */}
                    <div style={{flex:1,minWidth:0}}>
                      <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:4}}>
                        <span style={{fontSize:13,fontWeight:600,color:"#111827",
                          overflow:"hidden",textOverflow:"ellipsis",whiteSpace:"nowrap",maxWidth:"60%"}}>{item.name}</span>
                        <div style={{display:"flex",gap:8,fontSize:11,color:"#4b5563",flexShrink:0}}>
                          {item.salesAmt>0 && <span style={{color:"#d97706"}}>{won(item.salesAmt)}</span>}
                          {item.salesCnt>0 && <span>{item.salesCnt}건</span>}
                          {item.orderQty>0 && <span style={{color:"#3b82f6"}}>{item.orderQty}벌</span>}
                        </div>
                      </div>
                      <div style={{height:6,background:"#ffffff",borderRadius:3,overflow:"hidden"}}>
                        <div style={{height:"100%",width:`${pct}%`,background:color,borderRadius:3,
                          transition:"width 0.5s ease"}}/>
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
        }

        {ranking.length > 0 && (
          <div style={{marginTop:12,paddingTop:10,borderTop:"1px solid #e5e7eb",
            fontSize:11,color:"#9ca3af",display:"flex",gap:16,flexWrap:"wrap"}}>
            <span>📊 매출금액 기준</span>
            <span>🔵 벌 수 = 단체복 주문 입고 수량</span>
            <span>총 {ranking.length}종 집계</span>
          </div>
        )}
      </div>

      <div style={{background:"#ffffff",border:"1px solid #e5e7eb",borderRadius:12,padding:"16px 20px",marginBottom:14}}>
        <div style={{fontSize:12,color:"#6b7280",marginBottom:12}}>{yr}년 월별 매출 & 순이익</div>
        <ResponsiveContainer width="100%" height={240}>
          <ComposedChart data={mData} margin={{top:5,right:10,left:0,bottom:0}}>
            <CartesianGrid strokeDasharray="3 3" stroke="#ffffff"/>
            <XAxis dataKey="name" tick={{fill:"#6b7280",fontSize:11}} axisLine={false} tickLine={false}/>
            <YAxis tickFormatter={v=>v>=10000?Math.round(v/10000)+"만":v} tick={{fill:"#6b7280",fontSize:10}} axisLine={false} tickLine={false}/>
            <Tooltip formatter={(v,n)=>[won(v),n]} contentStyle={{background:"#ffffff",border:"1px solid #d9dde3",borderRadius:8,color:"#111827",fontSize:11}}/>
            <Legend wrapperStyle={{fontSize:11,color:"#4b5563"}}/>
            <Bar dataKey="매출" fill="#d97706" radius={[3,3,0,0]} maxBarSize={36}/>
            <Bar dataKey="순이익" fill="#059669" radius={[3,3,0,0]} maxBarSize={36}/>
          </ComposedChart>
        </ResponsiveContainer>
      </div>
      <div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:12}}>
        <div style={{background:"#ffffff",border:"1px solid #e5e7eb",borderRadius:12,padding:"14px 18px"}}>
          <div style={{fontSize:12,color:"#6b7280",marginBottom:10}}>유니폼 vs 용품</div>
          <ResponsiveContainer width="100%" height={180}>
            <BarChart data={mData} margin={{top:0,right:5,left:0,bottom:0}}>
              <CartesianGrid strokeDasharray="3 3" stroke="#ffffff"/>
              <XAxis dataKey="name" tick={{fill:"#6b7280",fontSize:10}} axisLine={false} tickLine={false}/>
              <YAxis tickFormatter={v=>v>=10000?Math.round(v/10000)+"만":v} tick={{fill:"#6b7280",fontSize:9}} axisLine={false} tickLine={false}/>
              <Tooltip formatter={(v,n)=>[won(v),n]} contentStyle={{background:"#ffffff",border:"1px solid #d9dde3",borderRadius:8,color:"#111827",fontSize:10}}/>
              <Legend wrapperStyle={{fontSize:10,color:"#4b5563"}}/>
              <Bar dataKey="유니폼" fill="#3b82f6" radius={[2,2,0,0]} maxBarSize={22}/>
              <Bar dataKey="용품" fill="#8b5cf6" radius={[2,2,0,0]} maxBarSize={22}/>
            </BarChart>
          </ResponsiveContainer>
        </div>
        <div style={{background:"#ffffff",border:"1px solid #e5e7eb",borderRadius:12,padding:"14px 18px"}}>
          <div style={{fontSize:12,color:"#6b7280",marginBottom:10}}>순이익 추이</div>
          <ResponsiveContainer width="100%" height={180}>
            <LineChart data={mData} margin={{top:0,right:5,left:0,bottom:0}}>
              <CartesianGrid strokeDasharray="3 3" stroke="#ffffff"/>
              <XAxis dataKey="name" tick={{fill:"#6b7280",fontSize:10}} axisLine={false} tickLine={false}/>
              <YAxis tickFormatter={v=>v>=10000?Math.round(v/10000)+"만":v} tick={{fill:"#6b7280",fontSize:9}} axisLine={false} tickLine={false}/>
              <Tooltip formatter={(v,n)=>[won(v),n]} contentStyle={{background:"#ffffff",border:"1px solid #d9dde3",borderRadius:8,color:"#111827",fontSize:10}}/>
              <Line type="monotone" dataKey="순이익" stroke="#059669" strokeWidth={2} dot={{fill:"#059669",r:2}} activeDot={{r:4}}/>
            </LineChart>
          </ResponsiveContainer>
        </div>
      </div>
    </div>
  );
}
function SalesTable({type,sales,onEdit,onDel,onToggle}){
  const curYr = new Date().getFullYear();
  const [yr,setYr]=useState(curYr);
  const [mo,setMo]=useState("");
  const [q,setQ]=useState("");

  const years = useMemo(()=>{
    const sy = [...new Set(sales.map(s=>s.date?.slice(0,4)).filter(Boolean))].map(Number).sort((a,b)=>b-a);
    if(!sy.includes(curYr)) sy.unshift(curYr);
    return sy.length ? sy : [curYr];
  },[sales]);

  const fil=useMemo(()=>sales.filter(s=>{
    const y=s.date?.startsWith(String(yr));
    const m=mo?s.date?.startsWith(`${yr}-${String(mo).padStart(2,"0")}`):y;
    const sq=!q||(s.customer||"").includes(q)||(s.detail||"").includes(q)||(s.itemName||"").includes(q);
    return m&&sq;
  }),[sales,yr,mo,q]);

  const totS=fil.reduce((a,s)=>a+Number(s.sales||0),0);
  const totC=fil.reduce((a,s)=>a+Number(s.cost||0),0);
  const totQ=fil.reduce((a,s)=>a+Number(s.qty||0),0);

  // 12컬럼: 날짜/거래처/유형/내역/수량/매출/원가/순이익/결제/입금/송장/관리
  const gc={gridTemplateColumns:"86px 110px 88px 1fr 58px 88px 74px 86px 74px 62px 70px 88px"};

  return(
    <div>
      <div style={GS.toolbar}>
        <select style={GS.sSel} value={yr} onChange={e=>setYr(Number(e.target.value))}>
          {years.map(y=><option key={y} value={y}>{y}년</option>)}
        </select>
        <select style={GS.sSel} value={mo} onChange={e=>setMo(e.target.value)}>
          <option value="">전체</option>
          {MONTHS.map((m,i)=><option key={i+1} value={i+1}>{m}</option>)}
        </select>
        <input style={{...GS.sInp,flex:1,maxWidth:200}} placeholder="거래처·상품명 검색..." value={q} onChange={e=>setQ(e.target.value)}/>
        <SumPill label="매출" val={won(totS)} color="#d97706"/>
        <SumPill label="순이익" val={won(totS-totC)} color="#059669"/>
        <SumPill label={`${fil.length}건`} val={`총 ${totQ}개`} color="#3b82f6"/>
      </div>
      {sales.length===0
        ? <EmptyState icon="📊" msg="매출 내역 없음" sub="재고 관리에서 출고 처리하면 자동 등록됩니다"/>
        : fil.length===0
          ? <EmptyState icon="🔍" msg={`${yr}년 매출 없음`} sub="다른 연도를 선택하거나 검색어를 변경해보세요"/>
          : <div style={GS.tbl}>
              {/* 헤더 */}
              <div style={{...GS.tRow,...gc,background:"#f3f4f6",borderTop:"none",fontSize:10,fontWeight:600,color:"#6b7280"}}>
                <span>날짜</span>
                <span>거래처</span>
                <span>유형</span>
                <span>내역</span>
                <span style={{textAlign:"center"}}>수량</span>
                <span style={{textAlign:"right"}}>매출</span>
                <span style={{textAlign:"right"}}>원가</span>
                <span style={{textAlign:"right"}}>순이익</span>
                <span style={{textAlign:"center"}}>결제</span>
                <span style={{textAlign:"center"}}>입금</span>
                <span>송장</span>
                <span style={{textAlign:"center"}}>관리</span>
              </div>
              {/* 데이터 행 */}
              {fil.map(s=>{
                const prof=Number(s.sales||0)-Number(s.cost||0);
                return <div key={s.id} style={{...GS.tRow,...gc,...(!s.paid?{background:"rgba(239,68,68,0.03)"}:{})}}>
                  <span style={{fontSize:11,color:"#4b5563"}}>{s.date||"-"}</span>
                  <span style={{fontWeight:500,overflow:"hidden",textOverflow:"ellipsis",whiteSpace:"nowrap",fontSize:12}}>{s.customer||"-"}</span>
                  <span style={{fontSize:10}}>
                    <span style={{background:"#1d4ed8",color:"white",padding:"1px 5px",borderRadius:3,whiteSpace:"nowrap"}}>
                      {s.orderType||"-"}
                    </span>
                  </span>
                  <span style={{fontSize:11,color:"#4b5563",overflow:"hidden",textOverflow:"ellipsis",whiteSpace:"nowrap"}}>
                    {s.source==="출고"&&<span style={{background:"rgba(16,185,129,0.15)",border:"1px solid #059669",color:"#047857",fontSize:9,padding:"1px 5px",borderRadius:3,marginRight:4}}>출고</span>}
                    {s.isDelivery&&<span style={{background:"rgba(245,158,11,0.15)",border:"1px solid #d97706",color:"#92400e",fontSize:9,padding:"1px 5px",borderRadius:3,marginRight:4}}>직배</span>}
                    {s.detail||s.itemName||"-"}
                  </span>
                  <span style={{textAlign:"center",fontSize:12,color:"#374151",fontWeight:600}}>
                    {s.qty||"-"}
                    {s.sizeKey&&<span style={{fontSize:9,color:"#6b7280",display:"block"}}>{s.sizeKey}</span>}
                  </span>
                  <span style={{textAlign:"right",fontWeight:600,color:"#d97706",fontSize:12}}>{fmt(s.sales)}</span>
                  <span style={{textAlign:"right",color:"#6b7280",fontSize:12}}>{fmt(s.cost)}</span>
                  <span style={{textAlign:"right",fontWeight:600,color:prof>=0?"#059669":"#ef4444",fontSize:12}}>{fmt(prof)}</span>
                  <span style={{textAlign:"center"}}><PayTag method={s.payMethod}/></span>
                  <span style={{textAlign:"center"}}><PaidBtn paid={s.paid} onClick={()=>onToggle(s.id)}/></span>
                  <span style={{fontSize:10,color:"#6b7280",overflow:"hidden",textOverflow:"ellipsis",whiteSpace:"nowrap"}}>{s.tracking||"-"}</span>
                  <div style={{display:"flex",gap:3,justifyContent:"center"}}>
                    <MBtn onClick={()=>onEdit(s)}>수정</MBtn>
                    <MBtn red onClick={()=>onDel(s.id)}>삭제</MBtn>
                  </div>
                </div>;
              })}
            </div>
      }
    </div>
  );
}
/* ── 단체복 매출 탭 ── */
function GroupSaleTab({uSales, onToggle, onEdit, onDel}){
  const [yr,  setYr]  = useState(new Date().getFullYear());
  const [mo,  setMo]  = useState("");
  const [q,   setQ]   = useState("");

  const grouped = useMemo(()=>
    uSales.filter(s=>s.orderType==="단체복 등판 제작"||s.source==="단체복주문")
  ,[uSales]);

  const fil = useMemo(()=>grouped.filter(s=>{
    const y=s.date?.startsWith(String(yr));
    const m=mo?s.date?.startsWith(`${yr}-${String(mo).padStart(2,"0")}`):y;
    const sq=!q||(s.customer||"").includes(q)||(s.detail||"").includes(q);
    return m&&sq;
  }),[grouped,yr,mo,q]);

  const totS=fil.reduce((a,s)=>a+Number(s.sales||0),0);
  const totC=fil.reduce((a,s)=>a+Number(s.cost||0),0);

  if(grouped.length===0) return <EmptyState icon="🏆" msg="단체복 매출 없음" sub="주문·명단 관리에서 입고완료 처리하면 자동 등록됩니다"/>;

  return(
    <div>
      <div style={GS.toolbar}>
        <select style={GS.sSel} value={yr} onChange={e=>setYr(Number(e.target.value))}>
          {[2023,2024,2025,2026,2027].map(y=><option key={y}>{y}</option>)}
        </select>
        <select style={GS.sSel} value={mo} onChange={e=>setMo(e.target.value)}>
          <option value="">전체</option>
          {MONTHS.map((m,i)=><option key={i+1} value={String(i+1).padStart(2,"0")}>{m}</option>)}
        </select>
        <input style={{...GS.sInp,flex:1,maxWidth:200}} placeholder="거래처·내역 검색..." value={q} onChange={e=>setQ(e.target.value)}/>
        <SumPill label="단체복 매출" val={won(totS)} color="#d97706"/>
        <SumPill label="순이익" val={won(totS-totC)} color="#059669"/>
        <SumPill label="건수" val={fil.length+"건"} color="#3b82f6"/>
      </div>
      {fil.length===0?<EmptyState icon="🔍" msg="검색 결과 없음"/>:
        <div style={GS.tbl}>
          <div style={{display:"grid",gridTemplateColumns:"88px 120px 1fr 90px 75px 85px 70px 90px 80px",gap:6,padding:"8px 14px",background:"#f3f4f6",fontSize:10,fontWeight:600,color:"#6b7280"}}>
            <span>날짜</span><span>거래처</span><span>내역</span>
            <span style={{textAlign:"right"}}>매출</span><span style={{textAlign:"right"}}>원가</span>
            <span style={{textAlign:"right"}}>순이익</span>
            <span style={{textAlign:"center"}}>결제</span><span style={{textAlign:"center"}}>입금</span>
            <span style={{textAlign:"center"}}>관리</span>
          </div>
          {fil.map(s=>{
            const prof=Number(s.sales||0)-Number(s.cost||0);
            return(
              <div key={s.id} style={{display:"grid",gridTemplateColumns:"88px 120px 1fr 90px 75px 85px 70px 90px 80px",gap:6,padding:"9px 14px",borderTop:"1px solid #e5e7eb",alignItems:"center",fontSize:12}}>
                <span style={{fontSize:11,color:"#4b5563"}}>{s.date}</span>
                <span style={{fontWeight:500,overflow:"hidden",textOverflow:"ellipsis",whiteSpace:"nowrap"}}>{s.customer||"-"}</span>
                <span style={{fontSize:11,color:"#4b5563",overflow:"hidden",textOverflow:"ellipsis",whiteSpace:"nowrap"}}>
                  <span style={{background:"rgba(245,158,11,0.15)",border:"1px solid #d97706",color:"#92400e",fontSize:9,padding:"1px 5px",borderRadius:3,marginRight:4}}>단체복</span>
                  {s.detail||"-"}
                </span>
                <span style={{textAlign:"right",fontWeight:600,color:"#d97706",fontSize:12}}>{fmt(s.sales)}</span>
                <span style={{textAlign:"right",color:"#6b7280",fontSize:12}}>{fmt(s.cost)}</span>
                <span style={{textAlign:"right",fontWeight:600,color:prof>=0?"#059669":"#ef4444",fontSize:12}}>{fmt(prof)}</span>
                <span style={{textAlign:"center"}}><PayTag method={s.payMethod}/></span>
                <span style={{textAlign:"center"}}><PaidBtn paid={s.paid} onClick={()=>onToggle(s.id)}/></span>
                <div style={{display:"flex",gap:3,justifyContent:"center"}}>
                  <MBtn onClick={()=>onEdit(s)}>수정</MBtn>
                  <MBtn red onClick={()=>onDel(s.id)}>삭제</MBtn>
                </div>
              </div>
            );
          })}
        </div>
      }
    </div>
  );
}

/* ── 직배 탭 컴포넌트 ── */
function DeliveryTab({uSales, onToggle, onEdit, onDel}){
  const [yr,  setYr]  = useState(new Date().getFullYear());
  const [mo,  setMo]  = useState("");
  const [q,   setQ]   = useState("");
  const [expanded, setExpanded] = useState(null); // 펼쳐진 row id

  const deliveries = useMemo(()=>
    uSales.filter(s=>s.isDelivery||s.recipient?.name)
  ,[uSales]);

  const fil = useMemo(()=>deliveries.filter(s=>{
    const y=s.date?.startsWith(String(yr));
    const m=mo?s.date?.startsWith(`${yr}-${String(mo).padStart(2,"0")}`):y;
    const sq=!q||(s.customer||"").includes(q)||(s.recipient?.name||"").includes(q)||(s.detail||"").includes(q);
    return m&&sq;
  }),[deliveries,yr,mo,q]);

  const totS=fil.reduce((a,s)=>a+Number(s.sales||0),0);

  if(deliveries.length===0) return <EmptyState icon="🚚" msg="직배 내역 없음" sub="출고 처리 시 직배 배송 정보를 입력하면 여기에 표시됩니다"/>;

  return(
    <div>
      <div style={GS.toolbar}>
        <select style={GS.sSel} value={yr} onChange={e=>setYr(Number(e.target.value))}>
          {[2023,2024,2025,2026,2027].map(y=><option key={y}>{y}</option>)}
        </select>
        <select style={GS.sSel} value={mo} onChange={e=>setMo(e.target.value)}>
          <option value="">전체</option>
          {MONTHS.map((m,i)=><option key={i+1} value={String(i+1).padStart(2,"0")}>{m}</option>)}
        </select>
        <input style={{...GS.sInp,flex:1,maxWidth:200}} placeholder="거래처·받는사람 검색..."
          value={q} onChange={e=>setQ(e.target.value)}/>
        <SumPill label="직배 매출" val={won(totS)} color="#d97706"/>
        <SumPill label="건수"      val={fil.length+"건"} color="#3b82f6"/>
      </div>

      {fil.length===0?<EmptyState icon="🔍" msg="검색 결과 없음"/>:
        <div style={GS.tbl}>
          {/* 헤더 */}
          <div style={{display:"grid",gridTemplateColumns:"88px 110px 1fr 90px 75px 70px 90px 80px",gap:6,padding:"8px 14px",background:"#f3f4f6",fontSize:10,fontWeight:600,color:"#6b7280"}}>
            <span>날짜</span><span>거래처</span><span>품목 내역</span>
            <span style={{textAlign:"right"}}>매출</span><span style={{textAlign:"right"}}>원가</span>
            <span style={{textAlign:"center"}}>결제</span><span style={{textAlign:"center"}}>입금</span>
            <span style={{textAlign:"center"}}>관리</span>
          </div>

          {fil.map(s=>{
            const rcp = s.recipient||{};
            const isOpen = expanded===s.id;
            const prof = Number(s.sales||0)-Number(s.cost||0);
            return(
              <div key={s.id}>
                {/* 메인 row */}
                <div style={{display:"grid",gridTemplateColumns:"88px 110px 1fr 90px 75px 70px 90px 80px",gap:6,padding:"9px 14px",alignItems:"center",borderTop:"1px solid #e5e7eb",fontSize:12,cursor:"pointer",background:isOpen?"rgba(245,158,11,0.04)":"transparent"}}
                  onClick={()=>setExpanded(p=>p===s.id?null:s.id)}>
                  <span style={{fontSize:11,color:"#4b5563"}}>{s.date}</span>
                  <span style={{fontWeight:500,overflow:"hidden",textOverflow:"ellipsis",whiteSpace:"nowrap"}}>{s.customer||"-"}</span>
                  <span style={{fontSize:11,color:"#4b5563",overflow:"hidden",textOverflow:"ellipsis",whiteSpace:"nowrap"}}>
                    <span style={{background:"rgba(245,158,11,0.15)",border:"1px solid #d97706",color:"#92400e",fontSize:9,padding:"1px 5px",borderRadius:3,marginRight:4}}>직배</span>
                    {s.detail||"-"}
                    <span style={{marginLeft:6,fontSize:9,color:"#9ca3af"}}>{isOpen?"▲":"▼"}</span>
                  </span>
                  <span style={{textAlign:"right",fontWeight:600,color:"#d97706",fontSize:12}}>{fmt(s.sales)}</span>
                  <span style={{textAlign:"right",color:"#6b7280",fontSize:12}}>{fmt(s.cost)}</span>
                  <span style={{textAlign:"center"}}><PayTag method={s.payMethod}/></span>
                  <span style={{textAlign:"center"}}><PaidBtn paid={s.paid} onClick={e=>{e.stopPropagation();onToggle(s.id);}}/></span>
                  <div style={{display:"flex",gap:3,justifyContent:"center"}} onClick={e=>e.stopPropagation()}>
                    <MBtn onClick={()=>onEdit(s)}>수정</MBtn>
                    <MBtn red onClick={()=>onDel(s.id)}>삭제</MBtn>
                  </div>
                </div>

                {/* 직배 배송 정보 펼침 */}
                {isOpen && (
                  <div style={{background:"rgba(245,158,11,0.06)",borderTop:"1px solid rgba(245,158,11,0.15)",padding:"10px 16px 12px",marginLeft:0}}>
                    <div style={{fontSize:10,color:"#d97706",fontWeight:600,marginBottom:8}}>🚚 직배 배송 정보</div>
                    <div style={{display:"grid",gridTemplateColumns:"repeat(3,1fr)",gap:8}}>
                      <div>
                        <div style={{fontSize:9,color:"#6b7280",marginBottom:2}}>받는사람</div>
                        <div style={{fontSize:12,color:"#111827",fontWeight:500}}>{rcp.name||"—"}</div>
                      </div>
                      <div>
                        <div style={{fontSize:9,color:"#6b7280",marginBottom:2}}>연락처</div>
                        <div style={{fontSize:12,color:"#111827"}}>{rcp.phone||"—"}</div>
                      </div>
                      <div>
                        <div style={{fontSize:9,color:"#6b7280",marginBottom:2}}>주소</div>
                        <div style={{fontSize:12,color:"#111827"}}>{rcp.address||"—"}</div>
                      </div>
                    </div>
                    {s.memo&&<div style={{marginTop:8,fontSize:11,color:"#6b7280"}}>메모: {s.memo}</div>}
                    {s.tracking&&<div style={{marginTop:4,fontSize:11,color:"#6b7280"}}>송장번호: {s.tracking}</div>}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      }
    </div>
  );
}

function UnpaidTab({uSales,eSales,onToggle}){
  const rows=useMemo(()=>[...uSales.filter(s=>!s.paid).map(s=>({...s,_t:"uniform"})),...eSales.filter(s=>!s.paid).map(s=>({...s,_t:"equip"}))].sort((a,b)=>a.date>b.date?-1:1),[uSales,eSales]);
  const total=rows.reduce((a,s)=>a+Number(s.sales||0),0);
  const gc={gridTemplateColumns:"90px 70px 130px 1fr 100px 80px 100px"};
  return <div>
    <div style={{display:"flex",gap:10,marginBottom:12,alignItems:"center"}}>
      <div style={{fontWeight:600}}>미수금 목록</div>
      <div style={{background:"rgba(239,68,68,0.15)",border:"1px solid #ef4444",borderRadius:8,padding:"4px 12px",color:"#b91c1c",fontSize:12,fontWeight:600}}>총 {won(total)}</div>
    </div>
    {rows.length===0?<EmptyState icon="✅" msg="미수금 없음" sub="모든 입금 확인됨"/>:
      <div style={GS.tbl}>
        <div style={{...GS.tRow,...gc,background:"#f3f4f6",borderTop:"none",fontSize:10,fontWeight:600,color:"#6b7280"}}><span>날짜</span><span>구분</span><span>거래처</span><span>내역</span><span style={{textAlign:"right"}}>금액</span><span>결제</span><span style={{textAlign:"center"}}>처리</span></div>
        {rows.map(s=><div key={s.id} style={{...GS.tRow,...gc}}>
          <span style={{fontSize:11,color:"#4b5563"}}>{s.date}</span>
          <span style={{background:s._t==="uniform"?"#1d4ed8":"#d1fae5",color:"white",padding:"1px 6px",borderRadius:3,fontSize:10}}>{s._t==="uniform"?"유니폼":"용품"}</span>
          <span style={{fontWeight:500,overflow:"hidden",textOverflow:"ellipsis",whiteSpace:"nowrap"}}>{s.customer||"-"}</span>
          <span style={{fontSize:11,color:"#4b5563",overflow:"hidden",textOverflow:"ellipsis",whiteSpace:"nowrap"}}>
  {s.source==="출고"&&<span style={{background:"rgba(16,185,129,0.15)",border:"1px solid #059669",color:"#047857",fontSize:9,padding:"1px 5px",borderRadius:3,marginRight:4}}>출고</span>}
  {s.isDelivery&&<span style={{background:"rgba(245,158,11,0.15)",border:"1px solid #d97706",color:"#92400e",fontSize:9,padding:"1px 5px",borderRadius:3,marginRight:4}}>직배</span>}
  {s.detail||"-"}</span>
          <span style={{textAlign:"right",fontWeight:700,color:"#ef4444"}}>{fmt(s.sales)}</span>
          <span><PayTag method={s.payMethod}/></span>
          <div style={{textAlign:"center"}}><MBtn onClick={()=>onToggle(s._t,s.id)}>✓ 입금확인</MBtn></div>
        </div>)}
      </div>
    }
  </div>;
}
function SaleMod({type,initial,onClose,onSave,uniforms=[],agencies=[]}){ 
  const iU=type==="uniform";
  const [f,setF]=useState({date:td(),customer:"",orderType:iU?"단품판매":"라켓",detail:"",sales:"",cost:"",payMethod:"계좌이체",paid:false,tracking:"",memo:"",itemName:"",...(initial||{})});
  const s=(k,v)=>setF(p=>({...p,[k]:v}));
  const profit=Number(f.sales||0)-Number(f.cost||0);

  // ── 유니폼 선택 상태
  const [selUniId,setSelUniId]=useState(()=>{
    if(!iU||!initial?.itemName) return "";
    return uniforms.find(u=>u.name===initial.itemName)?.id||"";
  });

  // ── 단품판매: 사이즈별 수량
  const [sizeQtys,setSizeQtys]=useState(initial?.sizeQtys||{});

  // ── 단체복: 이전 방식 사이즈 멀티선택
  const [bulkSizeQtys,setBulkSizeQtys]=useState(initial?.sizeQtys||{});

  const selUni=uniforms.find(u=>u.id===selUniId)||null;
  const isSingle=f.orderType==="단품판매";

  // 단품: 사이즈 하나씩 선택
  const [selSize,setSelSize]=useState(initial?.selSize||"");
  const [selQty,setSelQty]=useState(initial?.selQty||1);
  const [priceType,setPriceType]=useState(initial?.priceType||"shopPrice"); // 단가 유형

  const pickUni=(id)=>{
    setSelUniId(id);
    setSizeQtys({}); setBulkSizeQtys({});
    setSelSize(""); setSelQty(1);
    const u=uniforms.find(x=>x.id===id);
    if(u){ s("itemName",u.name); s("detail",u.name); s("sales",""); s("cost",""); }
    else { s("itemName",""); s("detail",""); s("sales",""); s("cost",""); }
  };

  // 단품판매: 사이즈·수량 변경 → 자동계산
  const handleSingleChange=(sz,qty)=>{
    const newSz = sz !== undefined ? sz : selSize;
    const newQty = qty !== undefined ? Math.max(1, Number(qty)||1) : selQty;
    const maxStk = Number(selUni?.sizes?.[newSz]||0);
    const safeQty = Math.min(newQty, maxStk);

    setSelSize(newSz);
    setSelQty(safeQty);

    if(selUni && newSz){
      const sp = Number(selUni[priceType]||0);
      const cp = Number(selUni.costPrice||0);
      if(sp>0) s("sales", sp * safeQty);
      if(cp>0) s("cost",  cp * safeQty);
      s("detail", `${selUni.name} ${newSz} ${safeQty}벌`);
      setSizeQtys(newSz ? {[newSz]: safeQty} : {});
    }
  };

  // 단체복: 사이즈별 수량
  const setBulkSzQ=(sz,val)=>{
    const max=Number(selUni?.sizes?.[sz]||0);
    const v=Math.max(0,Math.min(Number(val)||0,max));
    setBulkSizeQtys(p=>{const n={...p};if(v===0)delete n[sz];else n[sz]=v;return n;});
  };
  const bulkTotal=Object.values(bulkSizeQtys).reduce((a,v)=>a+v,0);

  const handleSave=()=>{
    let payload={...f};
    if(iU && isSingle && selUni && selSize){
      payload.sizeQtys={[selSize]:selQty};
      payload.selSize=selSize; payload.selQty=selQty;
    } else if(iU && !isSingle && selUni && bulkTotal>0){
      payload.sizeQtys=bulkSizeQtys;
      if(!f.detail||f.detail===selUni?.name){
        const str=Object.entries(bulkSizeQtys).map(([sz,q])=>`${sz}×${q}`).join(", ");
        payload.detail=`${selUni.name} ${bulkTotal}벌 (${str})`;
      }
    }
    onSave(payload);
  };

  const SIZES_ORDER=["75","80","85","90","95","100","105","110","115","120"];
  const sortedSizes=(obj)=>Object.keys(obj||{}).sort((a,b)=>{
    const ia=SIZES_ORDER.indexOf(a),ib=SIZES_ORDER.indexOf(b);
    if(ia>=0&&ib>=0)return ia-ib; if(ia>=0)return -1; if(ib>=0)return 1; return a.localeCompare(b);
  });

  return <Modal title={`${iU?"👕 유니폼":"🏓 용품"} 매출 ${initial?"수정":"등록"}`} onClose={onClose}>
    <div style={GS.fGrid}>
      <MFR label="날짜"><input type="date" style={GS.inp} value={f.date} onChange={e=>s("date",e.target.value)}/></MFR>
      <MFR label="거래처명">
        <input style={GS.inp} value={f.customer}
          onChange={e=>s("customer",e.target.value)}
          placeholder="동호회명 입력 또는 선택"
          list="sale-agency-list"/>
        <datalist id="sale-agency-list">
          {agencies.map(a=><option key={a.id} value={a.name}>{a.agType?" ("+a.agType+")":""}</option>)}
        </datalist>
      </MFR>
    </div>
    <MFR label="주문유형"><div style={GS.chips}>{(iU?["단품판매","단체복 등판 제작","기타"]:["라켓","러버","공","가방","기타용품"]).map(t=><Chip key={t} active={f.orderType===t} onClick={()=>{s("orderType",t);setSelSize("");setSelQty(1);setSizeQtys({});setBulkSizeQtys({});if(selUni){s("sales","");s("cost","");s("detail",selUni.name);}}}>{t}</Chip>)}</div></MFR>

    {/* ── 유니폼 선택 (유니폼 매출 공통) ── */}
    {iU&&<MFR label="유니폼 선택">
      <select style={GS.inp} value={selUniId} onChange={e=>pickUni(e.target.value)}>
        <option value="">— 유니폼을 선택하세요 —</option>
        {[...uniforms].sort((a,b)=>(b.year||0)-(a.year||0)).map(u=>{
          const tot=Object.values(u.sizes||{}).reduce((a,v)=>a+Number(v||0),0);
          return <option key={u.id} value={u.id}>{u.name} ({u.year}년 · 재고 {tot}벌)</option>;
        })}
      </select>
    </MFR>}

    {/* ══ 단품판매 — 사이즈 + 수량 선택 ══ */}
    {iU && isSingle && selUni && (
      <MFR label="사이즈 & 수량 선택">
        <div style={{background:"#f3f4f6",borderRadius:10,border:"1px solid #e5e7eb",padding:"12px 14px"}}>
          {/* 유니폼 정보 */}
          <div style={{display:"flex",alignItems:"center",gap:10,marginBottom:12,paddingBottom:10,borderBottom:"1px solid #e5e7eb"}}>
            {selUni.imgSrc
              ?<img src={selUni.imgSrc} style={{width:40,height:40,objectFit:"cover",borderRadius:6,border:"1px solid #e5e7eb"}} alt=""/>
              :<div style={{width:40,height:40,borderRadius:6,background:"#ffffff",display:"flex",alignItems:"center",justifyContent:"center",fontSize:20}}>👕</div>
            }
            <div style={{flex:1}}>
              <div style={{fontWeight:600,fontSize:13,color:"#111827"}}>{selUni.name}</div>
              {/* 단가 유형 선택 탭 */}
              <div style={{display:"flex",gap:4,marginTop:6,flexWrap:"wrap"}}>
                {[["agencyPrice","대리점가"],["shopPrice","단체복가"],["netPrice","인터넷최저가"],["friendPrice","도매가"]].map(([key,label])=>{
                  const price=Number(selUni[key]||0);
                  const isActive=priceType===key;
                  return <button key={key} onClick={()=>{
                    setPriceType(key);
                    const sp=price; const cp=Number(selUni.costPrice||0);
                    if(sp>0&&selSize){ s("sales",sp*selQty); if(cp>0)s("cost",cp*selQty); }
                  }} style={{
                    padding:"3px 8px",borderRadius:6,fontSize:10,cursor:"pointer",
                    border:`1px solid ${isActive?"#d97706":price>0?"#d9dde3":"#ffffff"}`,
                    background:isActive?"rgba(245,158,11,0.15)":price>0?"#ffffff":"#f3f4f6",
                    color:isActive?"#92400e":price>0?"#4b5563":"#64748b",fontWeight:isActive?700:400,
                  }}>
                    {label}{price>0?` ${won(price)}`:" —"}
                  </button>;
                })}
              </div>
              {!["agencyPrice","shopPrice","netPrice","friendPrice"].some(k=>selUni[k]>0)&&
                <span style={{fontSize:10,color:"#ef4444",display:"block",marginTop:4}}>⚠ 재고관리에서 단가를 입력해주세요</span>}
            </div>
          </div>

          {/* 사이즈 선택 버튼 */}
          <div style={{marginBottom:10}}>
            <div style={{fontSize:11,color:"#6b7280",marginBottom:6,fontWeight:600}}>사이즈 선택</div>
            <div style={{display:"flex",flexWrap:"wrap",gap:5}}>
              {sortedSizes(selUni.sizes).map(sz=>{
                const stk=Number(selUni.sizes[sz]||0);
                const isSel=selSize===sz;
                const isEmpty=stk===0;
                return <button key={sz} disabled={isEmpty} onClick={()=>handleSingleChange(sz, selQty)}
                  style={{
                    padding:"6px 12px",borderRadius:7,border:`1px solid ${isSel?"#d97706":isEmpty?"#ffffff":"#d9dde3"}`,
                    background:isSel?"rgba(245,158,11,0.15)":isEmpty?"#f3f4f6":"#ffffff",
                    color:isSel?"#92400e":isEmpty?"#64748b":"#4b5563",
                    cursor:isEmpty?"default":"pointer",fontWeight:isSel?700:400,
                    fontSize:12,transition:"all 0.15s",position:"relative",
                  }}>
                  {sz}
                  <span style={{
                    display:"block",fontSize:9,marginTop:1,
                    color:isEmpty?"#ef4444":stk<=3?"#d97706":"#059669"
                  }}>{isEmpty?"품절":`${stk}개`}</span>
                </button>;
              })}
            </div>
          </div>

          {/* 수량 입력 (사이즈 선택 후) */}
          {selSize&&(
            <div style={{display:"flex",alignItems:"center",gap:10,paddingTop:10,borderTop:"1px solid #e5e7eb"}}>
              <div style={{fontSize:12,color:"#4b5563"}}>
                <span style={{color:"#d97706",fontWeight:700}}>{selSize}</span> 수량
                <span style={{fontSize:10,color:"#6b7280",marginLeft:4}}>(재고 {Number(selUni.sizes[selSize]||0)}개)</span>
              </div>
              <div style={{display:"flex",alignItems:"center",gap:6,marginLeft:"auto"}}>
                <button onClick={()=>handleSingleChange(undefined, selQty-1)} disabled={selQty<=1}
                  style={{width:28,height:28,borderRadius:7,background:selQty<=1?"#f3f4f6":"#ffffff",border:"1px solid #d9dde3",color:selQty<=1?"#64748b":"#111827",cursor:selQty<=1?"default":"pointer",fontSize:16,lineHeight:1,padding:0}}>−</button>
                <input type="number" min={1} max={Number(selUni.sizes[selSize]||0)}
                  value={selQty}
                  onChange={e=>handleSingleChange(undefined, e.target.value)}
                  style={{...GS.inp,width:54,textAlign:"center",fontWeight:700,fontSize:14,color:"#92400e",padding:"4px 6px"}}/>
                <button onClick={()=>handleSingleChange(undefined, selQty+1)} disabled={selQty>=Number(selUni.sizes[selSize]||0)}
                  style={{width:28,height:28,borderRadius:7,background:selQty>=Number(selUni.sizes[selSize]||0)?"#f3f4f6":"#ffffff",border:"1px solid #d9dde3",color:selQty>=Number(selUni.sizes[selSize]||0)?"#64748b":"#111827",cursor:selQty>=Number(selUni.sizes[selSize]||0)?"default":"pointer",fontSize:16,lineHeight:1,padding:0}}>+</button>
              </div>
            </div>
          )}

          {/* 자동계산 결과 미리보기 */}
          {selSize && Number(selUni[priceType]||0)>0 && (
            <div style={{marginTop:10,background:"#f3f4f6",borderRadius:7,padding:"8px 12px",border:"1px solid #dbeafe"}}>{(()=>{
              const sp=Number(selUni[priceType]||0); const cp=Number(selUni.costPrice||0);
              const ptLabel={agencyPrice:"대리점가",shopPrice:"단체복가",netPrice:"인터넷최저가",friendPrice:"도매가"}[priceType];
              return <>
                <div style={{display:"flex",justifyContent:"space-between",marginBottom:3}}>
                  <span style={{fontSize:11,color:"#6b7280"}}>매출액 ({ptLabel} {won(sp)} × {selQty}벌)</span>
                  <span style={{fontWeight:700,color:"#d97706",fontSize:13}}>{won(sp*selQty)}</span>
                </div>
                {cp>0&&<div style={{display:"flex",justifyContent:"space-between",marginBottom:3}}>
                  <span style={{fontSize:11,color:"#6b7280"}}>수입원가 ({won(cp)} × {selQty}벌)</span>
                  <span style={{fontWeight:700,color:"#4b5563",fontSize:13}}>{won(cp*selQty)}</span>
                </div>}
                {cp>0&&<div style={{display:"flex",justifyContent:"space-between",paddingTop:5,borderTop:"1px solid #e5e7eb"}}>
                  <span style={{fontSize:11,color:"#6b7280"}}>예상 순이익</span>
                  <span style={{fontWeight:700,color:"#059669",fontSize:13}}>{won((sp-cp)*selQty)}</span>
                </div>}
              </>;
            })()}
            </div>
          )}
        </div>
      </MFR>
    )}

    {/* ══ 단체복/기타 — 사이즈별 멀티 수량 ══ */}
    {iU && !isSingle && selUni && (
      <MFR label="사이즈별 수량 (단체복)">
        <div style={{background:"#f3f4f6",borderRadius:10,border:"1px solid #e5e7eb",padding:"10px 12px"}}>
          <div style={{display:"flex",alignItems:"center",gap:10,marginBottom:10,paddingBottom:8,borderBottom:"1px solid #e5e7eb"}}>
            {selUni.imgSrc
              ?<img src={selUni.imgSrc} style={{width:36,height:36,objectFit:"cover",borderRadius:5}} alt=""/>
              :<div style={{width:36,height:36,borderRadius:5,background:"#ffffff",display:"flex",alignItems:"center",justifyContent:"center",fontSize:18}}>👕</div>
            }
            <div style={{flex:1}}>
              <div style={{fontWeight:600,fontSize:12,color:"#111827"}}>{selUni.name}</div>
              <div style={{fontSize:10,color:"#6b7280",marginTop:1}}>{selUni.year}년도</div>
            </div>
            {bulkTotal>0&&<div style={{background:"rgba(245,158,11,0.15)",border:"1px solid #d97706",borderRadius:6,padding:"3px 9px",textAlign:"center"}}>
              <div style={{fontSize:9,color:"#d97706"}}>선택</div>
              <div style={{fontSize:14,fontWeight:800,color:"#92400e"}}>{bulkTotal}벌</div>
            </div>}
          </div>
          <div style={{display:"grid",gridTemplateColumns:"44px 1fr 44px 90px",gap:5,fontSize:10,color:"#6b7280",fontWeight:600,marginBottom:6,paddingLeft:2}}>
            <span>사이즈</span><span>재고 현황</span><span style={{textAlign:"center"}}>재고</span><span style={{textAlign:"center"}}>판매수량</span>
          </div>
          {sortedSizes(selUni.sizes).map(sz=>{
            const stk=Number(selUni.sizes[sz]||0);
            const sel=bulkSizeQtys[sz]||0;
            const maxStk=Math.max(...Object.values(selUni.sizes).map(v=>Number(v||0)),1);
            const empty=stk===0;
            return <div key={sz} style={{display:"grid",gridTemplateColumns:"44px 1fr 44px 90px",gap:5,alignItems:"center",marginBottom:5,opacity:empty?0.45:1}}>
              <span style={{fontSize:12,fontWeight:700,color:empty?"#9ca3af":sel>0?"#d97706":"#4b5563",textAlign:"center"}}>{sz}</span>
              <div style={{position:"relative",height:14,background:"#ffffff",borderRadius:3,overflow:"hidden"}}>
                {empty
                  ?<div style={{position:"absolute",inset:0,display:"flex",alignItems:"center",justifyContent:"center"}}><span style={{fontSize:9,color:"#ef4444",fontWeight:700}}>품절</span></div>
                  :<>
                    <div style={{position:"absolute",top:0,left:0,height:"100%",width:`${Math.round((stk/maxStk)*100)}%`,background:"#dbeafe",borderRadius:3}}/>
                    {sel>0&&<div style={{position:"absolute",top:0,left:0,height:"100%",width:`${Math.round((sel/stk)*100)}%`,background:"#d97706",borderRadius:3,transition:"width 0.2s"}}/>}
                  </>
                }
              </div>
              <span style={{fontSize:12,fontWeight:600,textAlign:"center",color:empty?"#ef4444":stk<=3?"#d97706":"#059669"}}>{stk}</span>
              <div style={{display:"flex",alignItems:"center",gap:2,justifyContent:"center"}}>
                <button disabled={empty||sel<=0} onClick={()=>setBulkSzQ(sz,sel-1)}
                  style={{width:20,height:20,borderRadius:4,background:empty||sel<=0?"#f3f4f6":"#ffffff",border:"1px solid #d9dde3",color:empty||sel<=0?"#64748b":"#111827",cursor:empty||sel<=0?"default":"pointer",fontSize:13,padding:0}}>−</button>
                <input type="number" min={0} max={stk} disabled={empty}
                  value={bulkSizeQtys[sz]||""}
                  onChange={e=>setBulkSzQ(sz,e.target.value)}
                  placeholder="0"
                  style={{...GS.inp,width:32,padding:"2px 3px",fontSize:12,textAlign:"center",color:sel>0?"#92400e":"#6b7280",fontWeight:sel>0?700:400}}/>
                <button disabled={empty||sel>=stk} onClick={()=>setBulkSzQ(sz,sel+1)}
                  style={{width:20,height:20,borderRadius:4,background:empty||sel>=stk?"#f3f4f6":"#ffffff",border:"1px solid #d9dde3",color:empty||sel>=stk?"#64748b":"#111827",cursor:empty||sel>=stk?"default":"pointer",fontSize:13,padding:0}}>+</button>
              </div>
            </div>;
          })}
          <div style={{display:"flex",gap:5,marginTop:6,paddingTop:8,borderTop:"1px solid #e5e7eb"}}>
            <SBtn onClick={()=>{const n={};sortedSizes(selUni.sizes).forEach(sz=>{if(Number(selUni.sizes[sz])>0)n[sz]=Number(selUni.sizes[sz]);});setBulkSizeQtys(n);}} color="#64748b">전체 선택</SBtn>
            <SBtn onClick={()=>setBulkSizeQtys({})} color="#fee2e2">초기화</SBtn>
            {bulkTotal>0&&<span style={{fontSize:11,color:"#d97706",alignSelf:"center",marginLeft:4}}>총 {bulkTotal}벌</span>}
          </div>
        </div>
      </MFR>
    )}

    <MFR label="거래내역"><textarea style={{...GS.inp,height:54,resize:"vertical"}} value={f.detail} onChange={e=>s("detail",e.target.value)} placeholder="예) 올가 단체복 38벌"/></MFR>
    <div style={GS.fGrid}>
      <MFR label="매출액"><input type="number" style={GS.inp} value={f.sales} onChange={e=>s("sales",e.target.value)}/></MFR>
      <MFR label="수입원가"><input type="number" style={GS.inp} value={f.cost} onChange={e=>s("cost",e.target.value)}/></MFR>
    </div>
    {(f.sales||f.cost)&&<div style={{display:"flex",justifyContent:"space-between",background:"#f3f4f6",borderRadius:6,padding:"7px 12px",marginBottom:10}}><span style={{fontSize:11,color:"#4b5563"}}>순이익</span><span style={{fontWeight:700,color:profit>=0?"#059669":"#ef4444"}}>{won(profit)}</span></div>}
    <div style={GS.fGrid}>
      <MFR label="결제수단"><select style={GS.inp} value={f.payMethod} onChange={e=>s("payMethod",e.target.value)}>{PAY_METHODS.map(m=><option key={m}>{m}</option>)}</select></MFR>
      <MFR label="입금여부"><div style={GS.chips}><Chip active={f.paid} onClick={()=>s("paid",true)} green>✓ 입금완료</Chip><Chip active={!f.paid} onClick={()=>s("paid",false)} red>미수금</Chip></div></MFR>
    </div>
    <MFR label="송장번호"><input style={GS.inp} value={f.tracking} onChange={e=>s("tracking",e.target.value)} placeholder="택배 송장번호"/></MFR>
    <div style={GS.mBtns}><SBtn onClick={handleSave} color={iU?"#d97706":"#059669"} full>{initial?"수정":"등록"}</SBtn><SBtn onClick={onClose} color="#64748b" full>취소</SBtn></div>
  </Modal>;
}
/* ═══════════════════════════════════════════════════════
   MODULE 4 — ORDERS
═══════════════════════════════════════════════════════ */
function OrdersPage({db}){
  const {orders,uniforms=[],agencies=[],sor,sag,sus,uSales=[],toast_}=db;
  const [tab,setTab]=useState("list");
  const [addMod,setAdd]=useState(false);
  const [detId,setDet]=useState(null);
  const [printId,setPrint]=useState(null);
  const [search,setSearch]=useState("");
  const [sf,setSF]=useState("all");

  const addOrder=async d=>{
    let finalD={...d};
    if(d.newAgency?.name?.trim()){
      const na={id:gid(),name:d.newAgency.name.trim(),agType:d.newAgency.agType||"대리점",
        phone:d.newAgency.phone||"",bizNo:d.newAgency.bizNo||"",address:"",manager:"",memo:""};
      await sag([na,...agencies]);
      finalD={...finalD,agencyId:na.id,customer:na.name,newAgency:null};
    }
    await sor([{...finalD,id:gid(),createdAt:td()},...orders]);
    toast_("주문 등록!");
  };
  const updOrder=async(id,patch)=>{ await sor(orders.map(o=>o.id===id?{...o,...patch}:o)); };
  const delOrder=async id=>{ await sor(orders.filter(o=>o.id!==id)); toast_("삭제"); };

  const fil=orders.filter(o=>{
    const ms=sf==="all"||o.status===sf;
    const mq=!search||(o.customer||"").includes(search)||(o.uniformName||"").includes(search);
    return ms&&mq;
  });
  const detOrder=orders.find(o=>o.id===detId);
  const printOrder=orders.find(o=>o.id===printId);

  return(
    <div>
      <div style={{display:"flex",gap:8,marginBottom:10,flexWrap:"wrap",alignItems:"center"}}>
        <input style={{...GS.sInp,width:200}} placeholder="거래처·유니폼 검색..." value={search} onChange={e=>setSearch(e.target.value)}/>
        <div style={{display:"flex",background:"#ffffff",borderRadius:8,overflow:"hidden",border:"1px solid #d9dde3"}}>
          <div style={{padding:"6px 12px",fontSize:12,color:tab==="list"?"#111827":"#6b7280",cursor:"pointer",background:tab==="list"?"#d9dde3":""}} onClick={()=>setTab("list")}>📃 목록</div>
          <div style={{padding:"6px 12px",fontSize:12,color:tab==="kanban"?"#111827":"#6b7280",cursor:"pointer",background:tab==="kanban"?"#d9dde3":""}} onClick={()=>setTab("kanban")}>🗂 칸반</div>
        </div>
        <SBtn onClick={()=>setAdd(true)} color="#d97706" style={{marginLeft:"auto"}}>+ 주문 등록</SBtn>
      </div>
      <div style={{display:"flex",gap:5,marginBottom:14,flexWrap:"wrap"}}>
        <div style={{...GS.sSel,padding:"5px 10px",borderRadius:20,cursor:"pointer",background:sf==="all"?"#1d4ed8":"#ffffff",border:sf==="all"?"1px solid #3b82f6":"1px solid #d9dde3",color:sf==="all"?"white":"#4b5563",fontSize:12,outline:"none"}} onClick={()=>setSF("all")}>전체 {orders.length}</div>
        {STATUS_FLOW.map(s=><div key={s.key} style={{padding:"5px 10px",borderRadius:20,cursor:"pointer",background:sf===s.key?s.bg:"#ffffff",border:sf===s.key?`1px solid ${s.color}`:"1px solid #d9dde3",color:sf===s.key?s.color:"#4b5563",fontSize:12}} onClick={()=>setSF(s.key)}>{s.label} {orders.filter(o=>o.status===s.key).length}</div>)}
      </div>
      {tab==="list"&&(fil.length===0?<EmptyState icon="📋" msg="주문 없음"/>:
        <div style={{display:"grid",gridTemplateColumns:"repeat(auto-fill,minmax(300px,1fr))",gap:14}}>
          {fil.map(o=><OrderCard key={o.id} order={o} onDetail={()=>setDet(o.id)} onPrint={()=>setPrint(o.id)} onStatus={k=>updOrder(o.id,{status:k})} onDelete={()=>delOrder(o.id)}/>)}
        </div>
      )}
      {tab==="kanban"&&<KanbanView orders={orders} onDetail={id=>setDet(id)} onStatus={(id,k)=>updOrder(id,{status:k})} onPrint={id=>setPrint(id)}/>}
      {addMod&&<OrderModal uniforms={uniforms} agencies={agencies} onClose={()=>setAdd(false)} onSave={d=>{addOrder(d);setAdd(false);}}/>}
      {detOrder&&<DetailModal order={detOrder} onClose={()=>setDet(null)} onUpdate={p=>updOrder(detId,p)} onPrint={()=>{setDet(null);setPrint(detId);}}/>}
      {printOrder&&<PrintModal order={printOrder} onClose={()=>setPrint(null)}/>}
    </div>
  );
}
function OrderCard({order,onDetail,onPrint,onStatus,onDelete}){
  const st=STATUS_FLOW.find(s=>s.key===order.status)||STATUS_FLOW[0];
  const tot=[...(order.topRoster||[]),...(order.botRoster||[])].reduce((a,r)=>a+Number(r.qty||1),0);
  const dl=order.dueDate?Math.ceil((new Date(order.dueDate)-new Date())/86400000):null;
  return <div style={{background:"#ffffff",border:"1px solid #e5e7eb",borderRadius:12,padding:14}}>
    <div style={{display:"flex",alignItems:"center",gap:8,marginBottom:6}}>
      <span style={{background:st.bg,color:st.color,border:`1px solid ${st.color}`,padding:"2px 8px",borderRadius:4,fontSize:10,fontWeight:600}}>{st.label}</span>
      <span style={{fontWeight:600,fontSize:13,flex:1,overflow:"hidden",textOverflow:"ellipsis",whiteSpace:"nowrap"}}>{order.customer||"-"}</span>
      {dl!=null&&<span style={{fontSize:11,fontWeight:700,color:dl<0?"#ef4444":dl<=3?"#d97706":"#6b7280"}}>{dl<0?`D+${Math.abs(dl)}`:dl===0?"D-Day":`D-${dl}`}</span>}
    </div>
    <div style={{fontSize:12,color:"#4b5563",marginBottom:8}}>{order.uniformName||"-"}</div>
    <div style={{display:"flex",gap:6,flexWrap:"wrap",marginBottom:8}}>
      {[["👕",`${tot}벌`],order.dueDate&&["📅",order.dueDate],order.amount&&["💰",won(order.amount)]].filter(Boolean).map((m,i)=><span key={i} style={{background:"#ffffff",borderRadius:5,padding:"2px 7px",fontSize:11,color:"#4b5563"}}>{m[0]} {m[1]}</span>)}
    </div>
    <div style={{display:"flex",alignItems:"center",marginBottom:4}}>
      {STATUS_FLOW.map((s,i)=><><div key={s.key} style={{width:10,height:10,borderRadius:"50%",background:order.status===s.key?s.color:STATUS_FLOW.findIndex(x=>x.key===order.status)>i?s.color+"44":"#ffffff",border:`1.5px solid ${order.status===s.key?s.color:"#d9dde3"}`,cursor:"pointer",flexShrink:0}} onClick={()=>onStatus(s.key)} title={s.label}/>{i<STATUS_FLOW.length-1&&<div key={`l${i}`} style={{flex:1,height:1.5,background:"#ffffff"}}/>}</>)}
    </div>
    <div style={{display:"flex",gap:5,marginTop:8,flexWrap:"wrap"}}>
      <SBtn onClick={onDetail} color="#dbeafe">📋 명단</SBtn>
      <SBtn onClick={onPrint} color="#64748b">🖨 출력</SBtn>
      <SBtn onClick={onDelete} color="#fee2e2">🗑</SBtn>
    </div>
  </div>;
}
function KanbanView({orders,onDetail,onStatus,onPrint}){
  return <div style={{display:"grid",gridTemplateColumns:"repeat(6,1fr)",gap:10,minWidth:900,overflowX:"auto"}}>
    {STATUS_FLOW.map(st=>{
      const cols=orders.filter(o=>o.status===st.key);
      return <div key={st.key} style={{background:"#ffffff",borderRadius:10,border:"1px solid #e5e7eb",overflow:"hidden"}}>
        <div style={{display:"flex",alignItems:"center",justifyContent:"space-between",padding:"9px 10px",borderBottom:`2px solid ${st.color}`}}>
          <span style={{color:st.color,fontWeight:600,fontSize:12}}>{st.label}</span>
          <span style={{background:st.bg,color:st.color,borderRadius:10,padding:"1px 7px",fontSize:11,fontWeight:600}}>{cols.length}</span>
        </div>
        <div style={{padding:"8px 8px",display:"flex",flexDirection:"column",gap:6,minHeight:200}}>
          {cols.map(o=><div key={o.id} style={{background:"#ffffff",borderRadius:7,padding:8,border:"1px solid #d9dde3"}}>
            <div style={{fontWeight:600,fontSize:12,marginBottom:3}}>{o.customer||"-"}</div>
            <div style={{fontSize:11,color:"#4b5563",marginBottom:5}}>{o.uniformName||"-"}</div>
            <div style={{display:"flex",gap:3,flexWrap:"wrap"}}>
              <SBtn onClick={()=>onDetail(o.id)} color="#dbeafe">명단</SBtn>
              <SBtn onClick={()=>onPrint(o.id)} color="#64748b">출력</SBtn>
              <select style={{background:"#f3f4f6",border:"1px solid #d9dde3",borderRadius:4,padding:"3px 4px",color:"#111827",fontSize:10,cursor:"pointer"}} value={o.status} onChange={e=>onStatus(o.id,e.target.value)}>
                {STATUS_FLOW.map(s=><option key={s.key} value={s.key}>{s.label}</option>)}
              </select>
            </div>
          </div>)}
        </div>
      </div>;
    })}
  </div>;
}
function OrderModal({uniforms=[],agencies=[],onClose,onSave}){
  const add14=()=>{const d=new Date();d.setDate(d.getDate()+14);return d.toISOString().slice(0,10);};

  // ── 거래처 모드
  const [agMode,setAgMode]=useState("existing");
  const [agencyId,setAgId]=useState("");
  const [newAg,setNewAg]=useState({name:"",agType:"대리점",phone:"",bizNo:""});
  const [contact,setContact]=useState("");

  // ── 유니폼 항목 (다중)
  const [uItems,setUItems]=useState(()=>{
    const f=uniforms[0];
    return [{lid:gid(),uniformId:f?.id||"",uniformName:f?.name||"",color:"",qty:"",shopPrice:f?Number(f.shopPrice||0):0}];
  });
  const addUItem=()=>{const f=uniforms[0];setUItems(p=>[...p,{lid:gid(),uniformId:f?.id||"",uniformName:f?.name||"",color:"",qty:"",shopPrice:f?Number(f.shopPrice||0):0}]);};
  const removeUItem=lid=>setUItems(p=>p.filter(x=>x.lid!==lid));
  const updateUItem=(lid,key,val)=>setUItems(p=>p.map(x=>{
    if(x.lid!==lid)return x;
    const up={...x,[key]:val};
    if(key==="uniformId"){const u=uniforms.find(u=>u.id===val);up.uniformName=u?.name||"";up.shopPrice=u?Number(u.shopPrice||0):0;}
    return up;
  }));

  // ── 시안 목록
  const [saves,setSaves]=useState([]);
  const [selDesigns,setSelD]=useState([]);
  useEffect(()=>{ld("ds:__saves",[]).then(raw=>{setSaves(raw.map(x=>typeof x==="string"?{key:x,custName:x,savedAt:null}:x));});},[]);
  const toggleDesign=meta=>setSelD(p=>p.some(d=>d.key===meta.key)?p.filter(d=>d.key!==meta.key):[...p,meta]);

  // ── 기본 필드
  const [dueDate,setDue]=useState(add14());
  const [status,setStatus]=useState("consulting");
  const [manager,setManager]=useState("");
  const [memo,setMemo]=useState("");
  const [err,setErr]=useState("");

  // ── 매출 합산 (명단접수 이상)
  const rosterSt=["roster","producing","shipping","done"];
  const showAmount=rosterSt.includes(status);
  const totalQty=uItems.reduce((a,x)=>a+Number(x.qty||0),0);
  const totalAmount=uItems.reduce((a,x)=>a+Number(x.shopPrice||0)*Number(x.qty||0),0);

  const resolveCustomer=()=>{
    if(agMode==="existing"){return agencies.find(a=>a.id===agencyId)?.name||"";}
    if(agMode==="new") return newAg.name.trim();
    return "";
  };

  const handleSave=()=>{
    setErr("");
    const cust=resolveCustomer();
    if(!cust){setErr("거래처명을 입력하거나 선택해주세요.");return;}
    const uniformName=uItems.map(x=>x.uniformName).filter(Boolean).join(", ")||"-";
    onSave({
      customer:cust,
      agencyId:agMode==="existing"?agencyId:"",
      newAgency:agMode==="new"?newAg:null,
      contact,uniformName,uniformItems:uItems,
      qty:totalQty||"",amount:totalAmount||"",
      designs:selDesigns,
      dueDate,status,manager,memo,
    });
  };

  const tabSt=act=>({padding:"6px 12px",borderRadius:7,fontSize:12,fontWeight:600,cursor:"pointer",border:"none",
    background:act?"#1d4ed8":"#ffffff",color:act?"#fff":"#4b5563"});
  const selSt={...GS.inp,fontSize:13,padding:"8px 10px"};

  return <Modal title="📦 주문 등록" onClose={onClose} wide>

    {/* ── 거래처 ── */}
    <div style={{marginBottom:14}}>
      <div style={{fontSize:12,color:"#4b5563",fontWeight:500,marginBottom:8}}>거래처</div>
      <div style={{display:"flex",gap:6,marginBottom:10}}>
        <button style={tabSt(agMode==="existing")} onClick={()=>setAgMode("existing")}>기존 거래처</button>
        <button style={tabSt(agMode==="new")} onClick={()=>setAgMode("new")}>+ 신규 등록</button>
      </div>
      {agMode==="existing"&&(
        <div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:8}}>
          <MFR label="거래처 선택">
            <select style={GS.inp} value={agencyId} onChange={e=>setAgId(e.target.value)}>
              <option value="">— 선택 안 함 —</option>
              {agencies.map(a=><option key={a.id} value={a.id}>{a.name}{a.agType?` (${a.agType})`:""}</option>)}
            </select>
          </MFR>
          <MFR label="연락처"><input style={GS.inp} value={contact} onChange={e=>setContact(e.target.value)} placeholder="010-0000-0000"/></MFR>
        </div>
      )}
      {agMode==="new"&&(
        <div style={{background:"#ffffff",borderRadius:8,padding:"12px",border:"1px solid #e5e7eb"}}>
          <div style={{fontSize:11,color:"#6b7280",marginBottom:8}}>📋 신규 거래처 — 저장 시 거래처 관리에 자동 등록</div>
          <div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:8}}>
            <MFR label="거래처명 *"><input style={GS.inp} value={newAg.name} onChange={e=>setNewAg(p=>({...p,name:e.target.value}))} placeholder="동호회명"/></MFR>
            <MFR label="유형">
              <select style={GS.inp} value={newAg.agType} onChange={e=>setNewAg(p=>({...p,agType:e.target.value}))}>
                {["대리점","소매점","단체","기타"].map(t=><option key={t}>{t}</option>)}
              </select>
            </MFR>
            <MFR label="연락처"><input style={GS.inp} value={newAg.phone} onChange={e=>setNewAg(p=>({...p,phone:e.target.value}))} placeholder="010-0000-0000"/></MFR>
            <MFR label="사업자번호"><input style={GS.inp} value={newAg.bizNo||""} onChange={e=>setNewAg(p=>({...p,bizNo:e.target.value}))} placeholder="000-00-00000"/></MFR>
          </div>
        </div>
      )}
    </div>

    {/* ── 유니폼 항목 (다중) ── */}
    <div style={{marginBottom:14}}>
      <div style={{display:"flex",alignItems:"center",justifyContent:"space-between",marginBottom:8}}>
        <span style={{fontSize:12,color:"#4b5563",fontWeight:500}}>유니폼 항목</span>
        <SBtn onClick={addUItem} color="#a7f3d0">+ 항목 추가</SBtn>
      </div>
      {uItems.map(it=>(
        <div key={it.lid} style={{background:"#ffffff",borderRadius:8,border:"1px solid #d9dde3",padding:"10px 12px",marginBottom:8}}>
          <div style={{display:"flex",gap:8,alignItems:"flex-start",flexWrap:"wrap"}}>
            <div style={{flex:2,minWidth:140}}>
              <div style={{fontSize:10,color:"#6b7280",marginBottom:3}}>유니폼</div>
              <select style={selSt} value={it.uniformId} onChange={e=>updateUItem(it.lid,"uniformId",e.target.value)}>
                <option value="">직접 입력</option>
                {uniforms.map(u=><option key={u.id} value={u.id}>{u.name}{u.year?` (${u.year})`:""}</option>)}
              </select>
              {!it.uniformId&&(<input style={{...selSt,marginTop:4}} value={it.uniformName} onChange={e=>updateUItem(it.lid,"uniformName",e.target.value)} placeholder="유니폼명 직접 입력"/>)}
            </div>
            <div style={{flex:1,minWidth:80}}>
              <div style={{fontSize:10,color:"#6b7280",marginBottom:3}}>색상</div>
              <input style={selSt} value={it.color} onChange={e=>updateUItem(it.lid,"color",e.target.value)} placeholder="예) 레드"/>
            </div>
            <div style={{minWidth:80}}>
              <div style={{fontSize:10,color:"#6b7280",marginBottom:3}}>수량</div>
              <div style={{display:"flex",alignItems:"center",gap:4}}>
                <button style={{width:28,height:32,background:"#64748b",border:"none",color:"white",borderRadius:5,cursor:"pointer",fontSize:16}} onClick={()=>updateUItem(it.lid,"qty",Math.max(1,Number(it.qty)-1))}>−</button>
                <input type="number" style={{...selSt,width:56,textAlign:"center"}} value={it.qty} min={1} onChange={e=>updateUItem(it.lid,"qty",Number(e.target.value)||"")}/>
                <button style={{width:28,height:32,background:"#64748b",border:"none",color:"white",borderRadius:5,cursor:"pointer",fontSize:16}} onClick={()=>updateUItem(it.lid,"qty",Number(it.qty||0)+1)}>+</button>
              </div>
            </div>
            {it.shopPrice>0&&(
              <div style={{minWidth:80}}>
                <div style={{fontSize:10,color:"#6b7280",marginBottom:3}}>단체복가</div>
                <div style={{fontSize:12,color:"#d97706",fontWeight:600,paddingTop:8}}>{Number(it.shopPrice).toLocaleString()}원</div>
              </div>
            )}
            {uItems.length>1&&(<button onClick={()=>removeUItem(it.lid)} style={{background:"#fee2e2",border:"none",color:"#111827",borderRadius:6,padding:"0 8px",height:32,cursor:"pointer",fontSize:14,alignSelf:"flex-end"}}>✕</button>)}
          </div>
        </div>
      ))}
      {showAmount&&totalQty>0&&(
        <div style={{background:"rgba(245,158,11,0.08)",border:"1px solid #d97706",borderRadius:8,padding:"10px 14px",display:"flex",justifyContent:"space-between",alignItems:"center"}}>
          <span style={{fontSize:12,color:"#4b5563"}}>단체복가 기준 매출 합산</span>
          <div style={{textAlign:"right"}}>
            <div style={{fontSize:14,fontWeight:700,color:"#92400e"}}>{totalAmount.toLocaleString()}원</div>
            <div style={{fontSize:10,color:"#6b7280"}}>총 {totalQty}벌</div>
          </div>
        </div>
      )}
    </div>

    {/* ── 등판 시안 연결 ── */}
    <div style={{marginBottom:14}}>
      <div style={{fontSize:12,color:"#4b5563",fontWeight:500,marginBottom:8}}>
        등판 시안 연결
        <span style={{fontSize:10,color:"#9ca3af",marginLeft:6}}>(등판 시안 제작 탭에서 저장된 시안 선택)</span>
      </div>
      {saves.length===0
        ?<div style={{fontSize:11,color:"#9ca3af",padding:"8px 12px",background:"#ffffff",borderRadius:6}}>저장된 시안 없음 — 등판 시안 제작 탭에서 먼저 저장해주세요</div>
        :(
          <div style={{display:"flex",flexWrap:"wrap",gap:6}}>
            {saves.map(sv=>{
              const sel=selDesigns.some(d=>d.key===sv.key);
              return(
                <div key={sv.key} onClick={()=>toggleDesign(sv)}
                  style={{padding:"6px 10px",borderRadius:7,cursor:"pointer",border:`1px solid ${sel?"#8b5cf6":"#d9dde3"}`,
                    background:sel?"rgba(139,92,246,0.15)":"#ffffff",fontSize:11,
                    color:sel?"#6d28d9":"#4b5563",userSelect:"none"}}>
                  {sel?"☑":"☐"} {sv.custName}
                  {sv.savedAt&&<span style={{fontSize:9,color:"#9ca3af",marginLeft:4}}>{sv.savedAt}</span>}
                </div>
              );
            })}
          </div>
        )
      }
      {selDesigns.length>0&&(
        <div style={{marginTop:6,fontSize:11,color:"#6d28d9"}}>✓ 선택된 시안: {selDesigns.map(d=>d.custName).join(", ")}</div>
      )}
    </div>

    {/* ── 진행 상태 ── */}
    <MFR label="초기 상태">
      <div style={GS.chips}>
        {STATUS_FLOW.map(st=>(
          <div key={st.key} style={{padding:"4px 9px",borderRadius:6,cursor:"pointer",fontSize:11,fontWeight:500,userSelect:"none",
            background:status===st.key?st.bg:"#ffffff",border:`1px solid ${status===st.key?st.color:"#d9dde3"}`,
            color:status===st.key?st.color:"#4b5563"
          }} onClick={()=>setStatus(st.key)}>{st.label}</div>
        ))}
      </div>
    </MFR>

    {/* ── 납기일/담당자 ── */}
    <div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:10,marginBottom:4}}>
      <MFR label="납기일"><input type="date" style={GS.inp} value={dueDate} onChange={e=>setDue(e.target.value)}/></MFR>
      <MFR label="담당자"><input style={GS.inp} value={manager} onChange={e=>setManager(e.target.value)}/></MFR>
    </div>

    <MFR label="메모"><textarea style={{...GS.inp,height:50,resize:"vertical"}} value={memo} onChange={e=>setMemo(e.target.value)} placeholder="색상 옵션, 특이사항 등"/></MFR>

    {err&&<div style={{color:"#dc2626",fontSize:12,marginBottom:8,padding:"6px 10px",background:"rgba(239,68,68,0.1)",borderRadius:6}}>⚠️ {err}</div>}

    <div style={GS.mBtns}>
      <SBtn onClick={handleSave} color="#d97706" full>등록</SBtn>
      <SBtn onClick={onClose} color="#64748b" full>취소</SBtn>
    </div>
  </Modal>;
}
function DetailModal({order,onClose,onUpdate,onPrint}){
  const [topR,setTop]=useState(order.topRoster||[]);
  const [botR,setBot]=useState(order.botRoster||[]);
  const [note,setNote]=useState(order.rosterNote||"");
  const [aR,setAR]=useState("top");
  const R=aR==="top"?topR:botR; const setR=aR==="top"?setTop:setBot;
  const addRow=()=>setR(p=>[...p,{id:gid(),name:"",backName:"",backNum:"",size:"100",qty:1}]);
  const updR=(id,k,v)=>setR(p=>p.map(r=>r.id===id?{...r,[k]:v}:r));
  const delR=id=>setR(p=>p.filter(r=>r.id!==id));
  return <Modal title="📋 명단 관리" onClose={onClose} wide>
    <div style={{fontSize:12,color:"#6b7280",marginBottom:12}}>{order.customer} · {order.uniformName}</div>
    <div style={{display:"flex",borderBottom:"1px solid #e5e7eb",marginBottom:12}}>
      {[["top",`상의 (${topR.reduce((a,r)=>a+Number(r.qty||1),0)}벌)`],["bot",`하의 (${botR.reduce((a,r)=>a+Number(r.qty||1),0)}벌)`]].map(([k,l])=>(
        <div key={k} style={{padding:"8px 16px",fontSize:12,fontWeight:500,color:aR===k?"#d97706":"#6b7280",cursor:"pointer",borderBottom:aR===k?"2px solid #d97706":"2px solid transparent"}} onClick={()=>setAR(k)}>{l}</div>
      ))}
      <div style={{marginLeft:"auto",alignSelf:"center"}}><SBtn onClick={onPrint} color="#64748b">🖨 출력</SBtn></div>
    </div>
    <div style={{border:"1px solid #e5e7eb",borderRadius:8,overflow:"hidden",marginBottom:8}}>
      <div style={{display:"grid",gridTemplateColumns:"32px 1fr 1.8fr 1fr 1fr 60px 26px",gap:4,padding:"5px 8px",background:"#f3f4f6",fontSize:10,fontWeight:600,color:"#6b7280"}}>
        <span style={{textAlign:"center"}}>번</span><span>성명</span><span>등이름</span><span>등번호</span><span>사이즈</span><span style={{textAlign:"center"}}>수량</span><span></span>
      </div>
      {R.map((r,i)=>(
        <div key={r.id} style={{display:"grid",gridTemplateColumns:"32px 1fr 1.8fr 1fr 1fr 60px 26px",gap:4,padding:"4px 8px",borderTop:"1px solid #e5e7eb",alignItems:"center"}}>
          <span style={{textAlign:"center",fontSize:11,color:"#6b7280"}}>{i+1}</span>
          <input style={{...GS.inp,padding:"4px 6px",fontSize:12}} placeholder="홍길동" value={r.name} onChange={e=>updR(r.id,"name",e.target.value)}/>
          <input style={{...GS.inp,padding:"4px 6px",fontSize:12}} placeholder="HONG.G.D" value={r.backName} onChange={e=>updR(r.id,"backName",e.target.value)}/>
          <input style={{...GS.inp,padding:"4px 6px",fontSize:12}} placeholder="10" value={r.backNum} onChange={e=>updR(r.id,"backNum",e.target.value)}/>
          <select style={{...GS.inp,padding:"4px 6px",fontSize:12,cursor:"pointer"}} value={r.size} onChange={e=>updR(r.id,"size",e.target.value)}>{SIZES.map(sz=><option key={sz}>{sz}</option>)}</select>
          <input type="number" min={1} style={{...GS.inp,padding:"4px 6px",fontSize:12,textAlign:"center"}} value={r.qty} onChange={e=>updR(r.id,"qty",e.target.value)}/>
          <button onClick={()=>delR(r.id)} style={{background:"#fee2e2",border:"none",borderRadius:3,color:"#111827",cursor:"pointer",fontSize:10,padding:"2px 4px"}}>✕</button>
        </div>
      ))}
    </div>
    <div style={{display:"flex",gap:8,alignItems:"center",marginBottom:12}}>
      <SBtn onClick={addRow} color="#dbeafe">+ 행 추가</SBtn>
      <span style={{fontSize:11,color:"#6b7280"}}>{R.length}명 / {R.reduce((a,r)=>a+Number(r.qty||1),0)}벌</span>
    </div>
    <MFR label="비고"><textarea style={{...GS.inp,height:50,resize:"vertical"}} value={note} onChange={e=>setNote(e.target.value)} placeholder="등판 내용 보내드리겠습니다. 확인 후 작업 부탁드립니다."/></MFR>
    <div style={GS.mBtns}><SBtn onClick={()=>{onUpdate({topRoster:topR,botRoster:botR,rosterNote:note});onClose();}} color="#d97706" full>💾 저장</SBtn><SBtn onClick={onClose} color="#64748b" full>취소</SBtn></div>
  </Modal>;
}
function PrintModal({order,onClose}){
  const ref=useRef();
  const hp=()=>{
    const s=document.createElement("style"); s.textContent=`@media print{body>*:not(#pp){display:none!important}#pp{display:block!important;position:fixed;top:0;left:0;width:100%;z-index:9999;background:white}@page{margin:10mm;size:A4 landscape;}}`;
    document.head.appendChild(s); ref.current.id="pp"; window.print(); document.head.removeChild(s);
  };
  const top=order.topRoster||[],bot=order.botRoster||[];
  const maxR=Math.max(top.length,bot.length,18);
  const rows=Array.from({length:maxR},(_,i)=>({top:top[i]||null,bot:bot[i]||null}));
  const dp=order.dueDate?order.dueDate.split("-"):[];
  const dsp=dp.length===3?`${parseInt(dp[1])}월 ${parseInt(dp[2])}일`:order.dueDate;
  return <Modal title="🖨 주문서 미리보기" onClose={onClose} wide>
    <div style={{textAlign:"right",marginBottom:10}}><SBtn onClick={hp} color="#d97706">🖨 인쇄 / PDF 저장</SBtn></div>
    <div style={{overflowX:"auto",background:"#e5e7eb",padding:16,borderRadius:8}}>
      <div ref={ref} style={{background:"white",color:"black",padding:"14px 18px",fontFamily:"'Malgun Gothic','Apple SD Gothic Neo',sans-serif",minWidth:860}}>
        <table style={{width:"100%",borderCollapse:"collapse",border:"2px solid #000",marginBottom:0}}>
          <tbody>
            <tr>
              <td rowSpan={3} style={{border:"1px solid #999",padding:"6px 10px",width:160,verticalAlign:"middle",textAlign:"center",borderRight:"2px solid #000"}}>
                <div style={{fontSize:20,fontWeight:700,letterSpacing:"-1px"}}>유니폼주문서</div>
              </td>
              <td style={{border:"1px solid #999",padding:"5px 8px",borderBottom:"1px solid #ccc"}}>
                <span style={{fontSize:11,color:"#444",fontWeight:600}}>유니폼 제목: </span>
                <span style={{fontSize:12,fontWeight:700}}>{order.uniformName||""}</span>
              </td>
              <td rowSpan={3} style={{border:"1px solid #999",padding:"6px 8px",width:100,verticalAlign:"middle",textAlign:"center",borderLeft:"2px solid #000"}}>
                <div style={{fontSize:11,color:"#444",fontWeight:600}}>납기일</div>
                <div style={{fontSize:15,fontWeight:700,marginTop:4}}>{dsp}</div>
              </td>
            </tr>
            <tr>
              <td style={{border:"1px solid #999",padding:"6px 10px",verticalAlign:"middle"}}>
                <span style={{fontSize:11,fontWeight:600,color:"#444",marginRight:8}}>비 고</span>
                <span style={{color:"#cc0000",fontWeight:700,fontSize:12}}>{order.rosterNote||"등판 내용 보내드리겠습니다. 확인 후 작업 부탁드립니다."}</span>
              </td>
            </tr>
            <tr>
              <td style={{border:"1px solid #999",padding:"4px 8px",fontSize:11}}>
                거래처: {order.customer||""}　연락처: {order.contact||""}　총: {[...top,...bot].reduce((a,r)=>a+Number(r.qty||1),0)}벌
              </td>
            </tr>
          </tbody>
        </table>
        <div style={{background:"#222",color:"white",textAlign:"center",padding:"5px 0",fontSize:13,fontWeight:700,letterSpacing:4}}>선 수 명 단</div>
        <table style={{width:"100%",borderCollapse:"collapse",fontSize:11}}>
          <thead>
            <tr>
              {["순번","성명","등이름","등번호","사이즈","수량"].map(h=><td key={h} style={{border:"1px solid #999",padding:"4px",background:"#404040",color:"white",textAlign:"center",fontWeight:600}}>{h}</td>)}
              <td style={{width:8,background:"white",border:"none"}}></td>
              {["순번","성명","번호","사이즈","비고"].map(h=><td key={h} style={{border:"1px solid #999",padding:"4px",background:"#808080",color:"white",textAlign:"center",fontWeight:600}}>{h}</td>)}
            </tr>
          </thead>
          <tbody>
            {rows.map((row,i)=><tr key={i}>
              <td style={{border:"1px solid #ddd",padding:"3px 4px",textAlign:"center",color:"#555",fontSize:10}}>{i+1}</td>
              <td style={{border:"1px solid #ddd",padding:"3px 5px"}}>{row.top?.name||""}</td>
              <td style={{border:"1px solid #ddd",padding:"3px 5px",fontWeight:row.top?.backName?600:400}}>{row.top?.backName||""}</td>
              <td style={{border:"1px solid #ddd",padding:"3px 5px",textAlign:"center"}}>{row.top?.backNum||""}</td>
              <td style={{border:"1px solid #ddd",padding:"3px 5px",textAlign:"center"}}>{row.top?.size||""}</td>
              <td style={{border:"1px solid #ddd",padding:"3px 5px",textAlign:"center"}}>{row.top?.qty!=null?row.top.qty:""}</td>
              <td style={{width:8,background:"white",border:"none"}}></td>
              <td style={{border:"1px solid #ddd",padding:"3px 4px",textAlign:"center",color:"#555",fontSize:10}}>{i+1}</td>
              <td style={{border:"1px solid #ddd",padding:"3px 5px"}}>{row.bot?.name||""}</td>
              <td style={{border:"1px solid #ddd",padding:"3px 5px",textAlign:"center"}}>{row.bot?.backNum||""}</td>
              <td style={{border:"1px solid #ddd",padding:"3px 5px",textAlign:"center"}}>{row.bot?.size||""}</td>
              <td style={{border:"1px solid #ddd",padding:"3px 5px"}}>{row.bot?.memo||""}</td>
            </tr>)}
          </tbody>
          <tfoot>
            <tr>
              <td colSpan={5} style={{border:"1px solid #999",padding:"4px",background:"#f0f0f0",textAlign:"right",fontSize:10}}>상의 합계</td>
              <td style={{border:"1px solid #999",padding:"4px",background:"#854d0e",textAlign:"center",fontWeight:700}}>{top.reduce((a,r)=>a+Number(r.qty||1),0)}</td>
              <td style={{width:8,background:"white",border:"none"}}></td>
              <td colSpan={3} style={{border:"1px solid #999",padding:"4px",background:"#f0f0f0",textAlign:"right",fontSize:10}}>하의 합계</td>
              <td style={{border:"1px solid #999",padding:"4px",background:"#854d0e",textAlign:"center",fontWeight:700}}>{bot.reduce((a,r)=>a+Number(r.qty||1),0)}</td>
              <td style={{border:"none"}}></td>
            </tr>
          </tfoot>
        </table>
      </div>
    </div>
  </Modal>;
}

/* ═══════════════════════════════════════════════════════
   MODULE 5-8 — CRM / PAYMENTS / INVOICES / MESSAGES
═══════════════════════════════════════════════════════ */
function CRMPage({db}){
  const {agencies=[],customers=[],templates,sag,sc,toast_}=db;
  const [addM,setAdd]=useState(false); const [editId,setEdit]=useState(null); const [msgId,setMsg]=useState(null); const [bulk,setBulk]=useState(false); const [selIds,setSel]=useState([]);
  const [search,setSearch]=useState(""); const [tf,setTF]=useState("전체"); const [rf,setRF]=useState("전체");
  const [dragOver,setDragOver]=useState(false); const [importMod,setImportMod]=useState(null);
  // ── 통합 거래처 목록: agencies 우선 + customers 중복 제거 병합
  const allItems = useMemo(()=>{
    const norm = a => ({
      ...a,
      _src: "agency",
      // 양쪽 필드 호환
      agType: a.agType || a.type || "기타",
      phone:  a.phone  || a.contact || "",
      email:  a.email  || "",
      region: a.region || "",
      bizNo:  a.bizNo  || a.bizNum  || "",
    });
    const normC = c => ({
      ...c,
      _src: "customer",
      agType: c.type || "기타",
      phone:  c.contact || "",
      bizNo:  c.bizNum || "",
    });
    const agIds   = new Set(agencies.map(a=>a.id));
    const agNames = new Set(agencies.map(a=>a.name));
    // customers 중 agencies에 없는 것만 추가
    const extraC = customers
      .filter(c=>!agIds.has(c.id) && !agNames.has(c.name))
      .map(normC);
    return [...agencies.map(norm), ...extraC];
  },[agencies, customers]);

  const fil = useMemo(()=>allItems.filter(c=>{
    const t = tf==="전체" || c.agType===tf;
    const r = rf==="전체" || c.region===rf;
    const q = !search||(c.name||"").includes(search)||(c.phone||"").includes(search);
    return t&&r&&q;
  }),[allItems,tf,rf,search]);

  const tog = id=>setSel(p=>p.includes(id)?p.filter(x=>x!==id):[...p,id]);

  // 새 거래처 → agencies(sag) 에 저장
  const addC = async d => {
    await sag([{...d, id:gid(), createdAt:td()}, ...agencies]);
    toast_("등록!");
  };
  const updC = async(id,d) => {
    if(agencies.some(a=>a.id===id)){
      await sag(agencies.map(a=>a.id===id?{...a,...d}:a));
    } else {
      await sc(customers.map(c=>c.id===id?{...c,...d}:c));
    }
    toast_("수정!");
  };
  const delC = async id => {
    if(agencies.some(a=>a.id===id)){
      await sag(agencies.filter(a=>a.id!==id));
    } else {
      await sc(customers.filter(c=>c.id!==id));
    }
    toast_("삭제");
  };
  const editC = allItems.find(c=>c.id===editId);
  const msgC  = allItems.find(c=>c.id===msgId);

  // 엑셀 내보내기
  const exportCRM = () => {
    exportCSV(`거래처목록_${td()}.csv`,
      ["거래처명","유형","연락처","이메일","지역","주소","사업자번호","메모"],
      allItems.map(c=>[c.name,c.agType||c.type||"-",c.phone||c.contact||"-",c.email||"-",c.region||"-",c.address||"-",c.bizNo||c.bizNum||"-",c.memo||"-"])
    );
    toast_("엑셀 파일 저장!");
  };

  // 템플릿 다운로드
  const downloadTemplate = () => {
    exportCSV("티밸런스_거래처_템플릿.csv",
      ["거래처명","유형","연락처","이메일","지역","주소","사업자번호","메모"],
      [
        ["서울탁구동호회","동호회","010-1234-5678","seoul@club.com","서울","서울시 강남구","","주 1회 정기모임"],
        ["강남중학교","학교/기관","02-1234-5678","","서울","서울시 강남구 대치동","","교복 주문"],
        ["김철수","개인","010-9876-5432","","경기","경기도 수원시","",""],
      ]
    );
    toast_("거래처 템플릿 다운로드!");
  };

  // CSV 파일 처리
  const parseCSV = (text) => {
    const lines = text.trim().split(/\r?\n/);
    const headers = lines[0].split(",").map(h=>h.replace(/^"|"$/g,"").trim());
    return lines.slice(1).filter(l=>l.trim()).map(line=>{
      const cols=[]; let cur="",inQ=false;
      for(const c of line){ if(c==='"'){inQ=!inQ;}else if(c===","&&!inQ){cols.push(cur.trim());cur="";}else{cur+=c;} }
      cols.push(cur.trim());
      const row={};
      headers.forEach((h,i)=>{ row[h]=(cols[i]||"").replace(/^"|"$/g,"").trim(); });
      return row;
    });
  };
  const handleCSVFile = (file) => {
    if(!file) return;
    const reader = new FileReader();
    reader.onload = (e) => {
      try {
        const rows = parseCSV(e.target.result);
        if(!rows.length){ toast_("데이터가 없습니다"); return; }
        setImportMod({ rows, filename: file.name });
      } catch(err) { toast_("CSV 파싱 오류: "+err.message); }
    };
    reader.readAsText(file, "UTF-8");
  };
  const handleDrop = (e) => {
    e.preventDefault(); setDragOver(false);
    const file = e.dataTransfer.files[0];
    if(file && file.name.endsWith(".csv")) handleCSVFile(file);
    else toast_("CSV 파일만 지원합니다");
  };

  return <div>
    {/* 구글시트 연동 가이드 */}
    <div style={{background:"#ffffff",border:"1px solid #dbeafe",borderRadius:12,padding:"12px 16px",marginBottom:12}}>
      <div style={{display:"flex",alignItems:"center",gap:8,marginBottom:8}}>
        <span style={{fontSize:16}}>📊</span>
        <span style={{fontWeight:600,fontSize:13,color:"#1d4ed8"}}>구글시트 연동 가이드</span>
      </div>
      <div style={{fontSize:12,color:"#6b7280",lineHeight:1.8,marginBottom:10}}>
        1. <b style={{color:"#111827"}}>템플릿 다운로드</b> → 구글 드라이브 업로드 → 거래처 입력<br/>
        2. <b style={{color:"#111827"}}>파일 → 다운로드 → CSV</b> 저장<br/>
        3. 아래 <b style={{color:"#111827"}}>드래그&드롭 영역</b>에 파일을 올리면 자동 등록!
      </div>
      <div style={{display:"flex",gap:8,flexWrap:"wrap"}}>
        <SBtn onClick={downloadTemplate} color="#1d4ed8">📥 거래처 템플릿</SBtn>
        <SBtn onClick={exportCRM} color="#0f766e">📊 현재 목록 엑셀 내보내기</SBtn>
      </div>
    </div>

    {/* CSV 드래그&드롭 */}
    <div
      onDrop={handleDrop}
      onDragOver={e=>{e.preventDefault();setDragOver(true);}}
      onDragLeave={()=>setDragOver(false)}
      style={{border:`2px dashed ${dragOver?"#3b82f6":"#d9dde3"}`,borderRadius:12,padding:"16px",textAlign:"center",marginBottom:14,cursor:"pointer",transition:"all 0.2s",background:dragOver?"rgba(59,130,246,0.08)":"transparent"}}
      onClick={()=>{ const inp=document.createElement("input"); inp.type="file"; inp.accept=".csv"; inp.onchange=e=>handleCSVFile(e.target.files[0]); inp.click(); }}
    >
      <div style={{fontSize:24,marginBottom:4}}>{dragOver?"⬇️":"📂"}</div>
      <div style={{fontSize:13,fontWeight:600,color:dragOver?"#1d4ed8":"#6b7280"}}>
        {dragOver?"파일을 놓으세요!":"CSV 파일을 드래그하거나 클릭해서 선택"}
      </div>
      <div style={{fontSize:11,color:"#9ca3af",marginTop:3}}>구글시트에서 내보낸 .csv 파일 지원</div>
    </div>

    <div style={GS.toolbar}>
      <input style={{...GS.sInp,width:180}} placeholder="이름·연락처 검색..." value={search} onChange={e=>setSearch(e.target.value)}/>
      <select style={GS.sSel} value={tf} onChange={e=>setTF(e.target.value)}><option value="전체">전체 유형</option>{[...CUST_TYPES,...["대리점","소매점","단체"]].filter((v,i,a)=>a.indexOf(v)===i).map(t=><option key={t}>{t}</option>)}</select>
      <select style={GS.sSel} value={rf} onChange={e=>setRF(e.target.value)}><option value="전체">전체 지역</option>{REGIONS.map(r=><option key={r}>{r}</option>)}</select>
      <div style={{marginLeft:"auto",display:"flex",gap:6}}>
        {selIds.length>0&&<SBtn onClick={()=>setBulk(true)} color="#6366f1">📨 단체문자({selIds.length}명)</SBtn>}
        <SBtn onClick={()=>setSel(selIds.length===fil.length?[]:fil.map(c=>c.id))} color="#64748b">{selIds.length===fil.length?"전체해제":"전체선택"}</SBtn>
        <SBtn onClick={()=>setAdd(true)} color="#3b82f6">+ 거래처 등록</SBtn>
      </div>
    </div>
    {fil.length===0?<EmptyState icon="👥" msg="등록된 거래처 없음"/>:
      <div style={{display:"grid",gridTemplateColumns:"repeat(auto-fill,minmax(270px,1fr))",gap:12}}>
        {fil.map(c=><div key={c.id} style={{background:"#ffffff",border:`1px solid ${selIds.includes(c.id)?"#3b82f6":"#ffffff"}`,borderRadius:10,padding:12}}>
          <div style={{display:"flex",alignItems:"center",gap:6,marginBottom:6}}>
            <input type="checkbox" checked={selIds.includes(c.id)} onChange={()=>tog(c.id)} style={{cursor:"pointer",accentColor:"#3b82f6"}}/>
            <TypeBadge type={c.agType||c.type||"기타"}/>
            {c.region&&<span style={{background:"#ffffff",borderRadius:4,padding:"1px 6px",fontSize:10,color:"#6b7280"}}>{c.region}</span>}
          </div>
          <div style={{fontWeight:600,fontSize:14,marginBottom:4}}>{c.name||"-"}</div>
          {(c.phone||c.contact)&&<div style={{fontSize:12,color:"#4b5563",marginBottom:2}}>📞 {c.phone||c.contact}</div>}
          {c.email&&<div style={{fontSize:12,color:"#4b5563",marginBottom:2}}>✉️ {c.email}</div>}
          {c.address&&<div style={{fontSize:12,color:"#4b5563",marginBottom:2}}>📍 {c.address}</div>}
          {(c.bizNo||c.bizNum)&&<div style={{fontSize:11,color:"#6b7280",marginBottom:2}}>🏢 {c.bizNo||c.bizNum}</div>}
          {c.memo&&<div style={{fontSize:11,color:"#6b7280",borderTop:"1px solid #e5e7eb",paddingTop:5,marginTop:5}}>📝 {c.memo}</div>}
          <div style={{display:"flex",gap:5,marginTop:8}}>
            <SBtn onClick={()=>setEdit(c.id)} color="#dbeafe">수정</SBtn>
            <SBtn onClick={()=>setMsg(c.id)} color="#ede9fe">💬 문자</SBtn>
            <SBtn onClick={()=>delC(c.id)} color="#fee2e2">삭제</SBtn>
          </div>
        </div>)}
      </div>
    }
    {addM&&<CustModal onClose={()=>setAdd(false)} onSave={d=>{addC(d);setAdd(false);}}/>}
    {editC&&<CustModal initial={editC} onClose={()=>setEdit(null)} onSave={d=>{updC(editId,d);setEdit(null);}}/>}
    {msgC&&<SendMsgModal targets={[msgC]} templates={templates} onClose={()=>setMsg(null)}/>}
    {bulk&&<SendMsgModal targets={allItems.filter(c=>selIds.includes(c.id))} templates={templates} onClose={()=>setBulk(false)} isBulk/>}
    {importMod&&<CRMImportModal modal={importMod} customers={allItems}
      onClose={()=>setImportMod(null)}
      onSave={async(arr)=>{ await sag([...arr,...agencies]); toast_(`거래처 ${arr.length}개 가져오기 완료!`); setImportMod(null); }}
    />}
  </div>;
}
function CustModal({initial,onClose,onSave}){
  const [f,setF]=useState({name:"",type:"동호회",contact:"",email:"",region:"",address:"",bizNum:"",memo:"",...(initial||{})});
  const s=(k,v)=>setF(p=>({...p,[k]:v}));
  return <Modal title={initial?"거래처 수정":"거래처 등록"} onClose={onClose}>
    <div style={GS.fGrid}>
      <MFR label="거래처명 *"><input style={GS.inp} value={f.name} onChange={e=>s("name",e.target.value)} placeholder="동호회명"/></MFR>
      <MFR label="유형"><div style={GS.chips}>{CUST_TYPES.map(t=><Chip key={t} active={f.type===t} onClick={()=>s("type",t)}>{t}</Chip>)}</div></MFR>
      <MFR label="연락처"><input style={GS.inp} value={f.contact} onChange={e=>s("contact",e.target.value)} placeholder="010-0000-0000"/></MFR>
      <MFR label="이메일"><input style={GS.inp} value={f.email} onChange={e=>s("email",e.target.value)}/></MFR>
      <MFR label="지역"><select style={GS.inp} value={f.region} onChange={e=>s("region",e.target.value)}><option value="">선택</option>{REGIONS.map(r=><option key={r}>{r}</option>)}</select></MFR>
      <MFR label="사업자번호"><input style={GS.inp} value={f.bizNum} onChange={e=>s("bizNum",e.target.value)} placeholder="000-00-00000"/></MFR>
    </div>
    <MFR label="주소"><input style={GS.inp} value={f.address} onChange={e=>s("address",e.target.value)}/></MFR>
    <MFR label="메모"><textarea style={{...GS.inp,height:50,resize:"vertical"}} value={f.memo} onChange={e=>s("memo",e.target.value)}/></MFR>
    <div style={GS.mBtns}><SBtn onClick={()=>{if(!f.name.trim())return;onSave(f);}} color="#3b82f6" full>{initial?"수정":"등록"}</SBtn><SBtn onClick={onClose} color="#64748b" full>취소</SBtn></div>
  </Modal>;
}

function CRMImportModal({ modal, customers, onClose, onSave }) {
  const { rows, filename } = modal;

  const parsed = useMemo(() => rows.map(row => ({
    id: gid(), createdAt: td(),
    name:    row["거래처명"] || row["이름"] || row["name"] || "",
    type:    CUST_TYPES.includes(row["유형"]) ? row["유형"] : "동호회",
    contact: row["연락처"] || row["전화"] || row["phone"] || "",
    email:   row["이메일"] || row["email"] || "",
    region:  REGIONS.includes(row["지역"]) ? row["지역"] : "",
    address: row["주소"] || row["address"] || "",
    bizNum:  row["사업자번호"] || row["사업자"] || "",
    memo:    row["메모"] || row["memo"] || "",
  })).filter(c => c.name), [rows]);

  const dups = parsed.filter(p => customers.some(c => c.name === p.name));

  return (
    <Modal title="📊 거래처 CSV 가져오기" onClose={onClose} wide>
      <div style={{background:"#ffffff",borderRadius:8,padding:"8px 12px",marginBottom:12,fontSize:12,color:"#4b5563"}}>
        📄 {filename} · {rows.length}행 감지 · {parsed.length}개 거래처 파싱됨
      </div>

      {dups.length > 0 && (
        <div style={{background:"rgba(245,158,11,0.1)",border:"1px solid #d97706",borderRadius:8,padding:"8px 12px",marginBottom:10,fontSize:12,color:"#92400e"}}>
          ⚠️ 이미 등록된 거래처 {dups.length}개: {dups.map(d=>d.name).join(", ")} — 중복 추가됩니다
        </div>
      )}

      <MFR label={`미리보기 (${parsed.length}개)`}>
        <div style={{maxHeight:300,overflowY:"auto",display:"flex",flexDirection:"column",gap:5}}>
          {parsed.length === 0 && (
            <div style={{color:"#ef4444",fontSize:12,padding:8}}>⚠️ 파싱된 데이터가 없습니다. 템플릿 형식을 확인해주세요.</div>
          )}
          {parsed.map((c,i) => (
            <div key={i} style={{background:"#ffffff",borderRadius:8,padding:"9px 12px",display:"flex",justifyContent:"space-between",alignItems:"center",gap:10}}>
              <div style={{flex:1,minWidth:0}}>
                <div style={{display:"flex",alignItems:"center",gap:6,marginBottom:2}}>
                  <span style={{fontWeight:600,fontSize:13}}>{c.name}</span>
                  <TypeBadge type={c.agType||c.type||"기타"}/>
                  {c.region && <span style={{background:"#f3f4f6",borderRadius:4,padding:"1px 6px",fontSize:10,color:"#6b7280"}}>{c.region}</span>}
                </div>
                <div style={{fontSize:11,color:"#6b7280",display:"flex",gap:10,flexWrap:"wrap"}}>
                  {(c.phone||c.contact) && <span>📞 {c.phone||c.contact}</span>}
                  {c.email   && <span>✉️ {c.email}</span>}
                  {c.address && <span>📍 {c.address}</span>}
                </div>
              </div>
              {dups.some(d=>d.name===c.name) && (
                <span style={{background:"rgba(245,158,11,0.2)",border:"1px solid #d97706",color:"#92400e",borderRadius:5,padding:"1px 7px",fontSize:10,flexShrink:0}}>중복</span>
              )}
            </div>
          ))}
        </div>
      </MFR>

      <div style={GS.mBtns}>
        <SBtn onClick={()=>onSave(parsed)} color="#3b82f6" full disabled={parsed.length===0}>
          ✅ {parsed.length}개 거래처 가져오기
        </SBtn>
        <SBtn onClick={onClose} color="#64748b" full>취소</SBtn>
      </div>
    </Modal>
  );
}

function PaymentsPage({db}){
  const {payments,customers,templates,sp,toast_}=db;
  const [addM,setAdd]=useState(false); const [filter,setFilter]=useState("전체"); const [search,setSearch]=useState("");
  const [msgTarget,setMsgTarget]=useState(null);
  const isMob = window.innerWidth < 768;
  const fil=useMemo(()=>payments.filter(p=>{ const f=filter==="전체"||(filter==="미수금"?!p.paid:p.paid); const q=!search||(p.customerName||"").includes(search)||(p.detail||"").includes(search); return f&&q; }),[payments,filter,search]);
  const unAmt=payments.filter(p=>!p.paid).reduce((a,p)=>a+Number(p.amount||0),0);
  const pAmt=payments.filter(p=>p.paid).reduce((a,p)=>a+Number(p.amount||0),0);
  const tog=async id=>{ await sp(payments.map(p=>p.id===id?{...p,paid:!p.paid,paidAt:!p.paid?td():null}:p)); };
  const del=async id=>{ await sp(payments.filter(p=>p.id!==id)); toast_("삭제"); };
  const add=async d=>{ await sp([{...d,id:gid(),createdAt:td()},...payments]); toast_("등록!"); };
  const exportPayments = () => {
    exportCSV(`입금내역_${td()}.csv`,
      ["날짜","거래처","내역","금액","결제수단","입금여부","입금일"],
      payments.map(p=>[p.date,p.customerName||"-",p.detail||"-",p.amount||0,p.payMethod||"-",p.paid?"완료":"미수금",p.paidAt||"-"])
    );
    toast_("엑셀 파일 저장!");
  };
  // 미수금 문자용 템플릿 자동 선택
  const unpaidTpl = templates?.find(t=>t.category==="결제") || templates?.[0];
  const gc={gridTemplateColumns:"95px 120px 1fr 100px 80px 75px 100px 100px"};
  return <div>
    {payments.filter(p=>!p.paid).length>0&&<div style={{display:"flex",gap:10,alignItems:"center",background:"rgba(239,68,68,0.1)",border:"1px solid #ef4444",borderRadius:10,padding:"10px 14px",marginBottom:14}}>
      <span style={{fontSize:20}}>⚠️</span><div><div style={{fontWeight:600,color:"#b91c1c"}}>미수금 알림</div><div style={{fontSize:12,color:"#dc2626"}}>{payments.filter(p=>!p.paid).length}건 · 총 {won(unAmt)}</div></div>
    </div>}
    <div style={{display:"flex",gap:8,marginBottom:14,flexWrap:"wrap"}}>
      <SumPill label="미수금" val={won(unAmt)} color="#ef4444"/>
      <SumPill label="입금완료" val={won(pAmt)} color="#059669"/>
      <SumPill label="전체" val={payments.length+"건"} color="#3b82f6"/>
    </div>
    <div style={GS.toolbar}>
      <div style={GS.chips}>{["전체","미수금","입금완료"].map(f=><div key={f} style={{...SI.chip,...(filter===f?{...SI.chipA,...(f==="미수금"?{background:"#fee2e2",borderColor:"#ef4444",color:"#b91c1c"}:{})}:{})}} onClick={()=>setFilter(f)}>{f}</div>)}</div>
      <input style={{...GS.sInp,flex:1,maxWidth:isMob?undefined:200}} placeholder="거래처·내역 검색..." value={search} onChange={e=>setSearch(e.target.value)}/>
      <SBtn onClick={exportPayments} color="#0f766e">📊 엑셀</SBtn>
      <SBtn onClick={()=>setAdd(true)} color="#3b82f6">+ 등록</SBtn>
    </div>
    {fil.length===0?<EmptyState icon="💳" msg="내역 없음"/>:
      isMob
      ? <div style={{display:"flex",flexDirection:"column",gap:10}}>
          {fil.map(p=><div key={p.id} style={{background:"#ffffff",borderRadius:12,border:`1px solid ${p.paid?"#ffffff":"#ef4444"}`,padding:14,...(!p.paid?{background:"rgba(239,68,68,0.04)"}:{})}}>
            <div style={{display:"flex",justifyContent:"space-between",alignItems:"flex-start",marginBottom:8}}>
              <div>
                <div style={{fontWeight:700,fontSize:15}}>{p.customerName||"-"}</div>
                <div style={{fontSize:12,color:"#4b5563",marginTop:2}}>{p.detail||"-"}</div>
              </div>
              <div style={{fontWeight:800,fontSize:17,color:p.paid?"#059669":"#ef4444"}}>{won(p.amount)}</div>
            </div>
            <div style={{display:"flex",gap:8,alignItems:"center",flexWrap:"wrap"}}>
              <span style={{fontSize:11,color:"#6b7280"}}>{p.date}</span>
              <PayTag method={p.payMethod}/>
              {p.paid&&<span style={{fontSize:11,color:"#6b7280"}}>입금 {p.paidAt}</span>}
              <div style={{marginLeft:"auto",display:"flex",gap:6}}>
                {!p.paid && <SBtn onClick={()=>setMsgTarget(p)} color="#ede9fe">💬 문자</SBtn>}
                <PaidBtn paid={p.paid} onClick={()=>tog(p.id)}/>
                <SBtn onClick={()=>del(p.id)} color="#fee2e2">🗑</SBtn>
              </div>
            </div>
          </div>)}
        </div>
      : <div style={GS.tbl}>
          <div style={{...GS.tRow,...gc,background:"#f3f4f6",borderTop:"none",fontSize:10,fontWeight:600,color:"#6b7280"}}><span>날짜</span><span>거래처</span><span>내역</span><span style={{textAlign:"right"}}>금액</span><span style={{textAlign:"center"}}>결제</span><span style={{textAlign:"center"}}>입금</span><span style={{textAlign:"center"}}>입금일</span><span style={{textAlign:"center"}}>관리</span></div>
          {fil.map(p=><div key={p.id} style={{...GS.tRow,...gc,...(!p.paid?{background:"rgba(239,68,68,0.04)"}:{})}}>
            <span style={{fontSize:11,color:"#4b5563"}}>{p.date}</span>
            <span style={{fontWeight:500,overflow:"hidden",textOverflow:"ellipsis",whiteSpace:"nowrap"}}>{p.customerName||"-"}</span>
            <span style={{fontSize:11,color:"#4b5563",overflow:"hidden",textOverflow:"ellipsis",whiteSpace:"nowrap"}}>{p.detail||"-"}</span>
            <span style={{textAlign:"right",fontWeight:700,color:p.paid?"#059669":"#ef4444"}}>{won(p.amount)}</span>
            <span style={{textAlign:"center"}}><PayTag method={p.payMethod}/></span>
            <span style={{textAlign:"center"}}><PaidBtn paid={p.paid} onClick={()=>tog(p.id)}/></span>
            <span style={{textAlign:"center",fontSize:11,color:"#6b7280"}}>{p.paidAt||"-"}</span>
            <div style={{textAlign:"center",display:"flex",gap:3,justifyContent:"center"}}>
              {!p.paid && <MBtn onClick={()=>setMsgTarget(p)}>💬문자</MBtn>}
              <MBtn red onClick={()=>del(p.id)}>삭제</MBtn>
            </div>
          </div>)}
        </div>
    }
    {addM&&<PayModal customers={customers} onClose={()=>setAdd(false)} onSave={d=>{add(d);setAdd(false);}}/>}
    {msgTarget&&<UnpaidMsgModal payment={msgTarget} templates={templates} onClose={()=>setMsgTarget(null)}/>}
  </div>;
}
function PayModal({customers,onClose,onSave}){
  const [f,setF]=useState({date:td(),customerName:"",detail:"",amount:"",payMethod:"계좌이체",paid:false,memo:""});
  const s=(k,v)=>setF(p=>({...p,[k]:v}));
  return <Modal title="입금 내역 등록" onClose={onClose}>
    <div style={GS.fGrid}>
      <MFR label="날짜"><input type="date" style={GS.inp} value={f.date} onChange={e=>s("date",e.target.value)}/></MFR>
      <MFR label="거래처명"><input style={GS.inp} value={f.customerName} onChange={e=>s("customerName",e.target.value)} placeholder="직접입력" list="pl"/><datalist id="pl">{customers.map(c=><option key={c.id} value={c.name}/>)}</datalist></MFR>
      <MFR label="금액"><input type="number" style={GS.inp} value={f.amount} onChange={e=>s("amount",e.target.value)}/></MFR>
      <MFR label="결제수단"><select style={GS.inp} value={f.payMethod} onChange={e=>s("payMethod",e.target.value)}>{PAY_METHODS.map(m=><option key={m}>{m}</option>)}</select></MFR>
    </div>
    <MFR label="내역"><input style={GS.inp} value={f.detail} onChange={e=>s("detail",e.target.value)} placeholder="예) 단체복 38벌 등판 제작비"/></MFR>
    <MFR label="입금여부"><div style={GS.chips}><Chip active={f.paid} onClick={()=>s("paid",true)} green>✓ 입금완료</Chip><Chip active={!f.paid} onClick={()=>s("paid",false)} red>미수금</Chip></div></MFR>
    <div style={GS.mBtns}><SBtn onClick={()=>onSave(f)} color="#3b82f6" full>등록</SBtn><SBtn onClick={onClose} color="#64748b" full>취소</SBtn></div>
  </Modal>;
}

function UnpaidMsgModal({ payment, templates, onClose }) {
  const defMsg = `안녕하세요, ${payment.customerName||"고객"}님!\n주문 금액 ${won(payment.amount)}의 입금이 아직 확인되지 않았습니다.\n${payment.detail ? `내역: ${payment.detail}\n` : ""}확인 후 입금 부탁드립니다.\n감사합니다. 🏓 티밸런스`;
  const [body, setBody] = useState(defMsg);
  const [phone, setPhone] = useState("");
  const [sent, setSent] = useState(false);
  const send = () => {
    window.open(`sms:${phone}?body=${encodeURIComponent(body)}`, "_blank");
    setSent(true);
  };
  return <Modal title="💬 미수금 문자 발송" onClose={onClose}>
    <div style={{background:"rgba(239,68,68,0.08)",border:"1px solid #ef4444",borderRadius:8,padding:"10px 12px",marginBottom:14}}>
      <div style={{fontSize:12,color:"#b91c1c",fontWeight:600}}>{payment.customerName} · {won(payment.amount)}</div>
      <div style={{fontSize:11,color:"#dc2626",marginTop:2}}>{payment.detail||"-"} · {payment.date}</div>
    </div>
    <MFR label="수신 번호"><input style={GS.inp} placeholder="010-0000-0000" value={phone} onChange={e=>setPhone(e.target.value)}/></MFR>
    <MFR label="메시지 (수정 가능)">
      <textarea style={{...GS.inp,height:160,resize:"vertical",lineHeight:1.7}} value={body} onChange={e=>setBody(e.target.value)}/>
      <div style={{fontSize:10,color:"#6b7280",marginTop:2}}>{body.length}자</div>
    </MFR>
    {sent&&<div style={{background:"rgba(16,185,129,0.1)",border:"1px solid #059669",borderRadius:6,padding:"7px 10px",color:"#047857",fontSize:12,marginBottom:6}}>✓ SMS 앱으로 연결됩니다. 앱에서 최종 발송해주세요.</div>}
    <div style={GS.mBtns}><SBtn onClick={send} color="#ede9fe" full>📱 문자 보내기</SBtn><SBtn onClick={onClose} color="#64748b" full>닫기</SBtn></div>
  </Modal>;
}

function InvoicesPage({db}){
  const {invoices,customers,si,toast_}=db;
  const [addM,setAdd]=useState(false); const [prvId,setPrv]=useState(null); const [search,setSearch]=useState(""); const [yr,setYr]=useState(new Date().getFullYear());
  const fil=useMemo(()=>invoices.filter(i=>(!yr||i.issuedAt?.startsWith(String(yr)))&&(!search||(i.customerName||"").includes(search))),[invoices,yr,search]);
  const totAmt=fil.reduce((a,i)=>a+Number(i.totalAmount||0),0);
  const add=async d=>{ await si([{...d,id:gid(),issuedAt:td()},...invoices]); toast_("세금계산서 발행!"); };
  const del=async id=>{ await si(invoices.filter(i=>i.id!==id)); toast_("삭제"); };
  const prv=invoices.find(i=>i.id===prvId);
  const gc={gridTemplateColumns:"100px 80px 140px 1fr 110px 90px 90px 110px"};
  return <div>
    <div style={GS.toolbar}>
      <select style={GS.sSel} value={yr} onChange={e=>setYr(Number(e.target.value))}>{[2024,2025,2026].map(y=><option key={y}>{y}년</option>)}</select>
      <input style={{...GS.sInp,flex:1,maxWidth:200}} placeholder="거래처명 검색..." value={search} onChange={e=>setSearch(e.target.value)}/>
      <SumPill label="합계금액" val={won(totAmt)} color="#d97706"/>
      <SBtn onClick={()=>setAdd(true)} color="#d97706" style={{marginLeft:"auto"}}>+ 세금계산서 발행</SBtn>
    </div>
    {fil.length===0?<EmptyState icon="🧾" msg="발행된 세금계산서 없음"/>:
      <div style={GS.tbl}>
        <div style={{...GS.tRow,...gc,background:"#f3f4f6",borderTop:"none",fontSize:10,fontWeight:600,color:"#6b7280"}}><span>발행일</span><span>번호</span><span>거래처</span><span>품목</span><span style={{textAlign:"right"}}>공급가액</span><span style={{textAlign:"right"}}>세액</span><span style={{textAlign:"right"}}>합계</span><span style={{textAlign:"center"}}>관리</span></div>
        {fil.map(inv=><div key={inv.id} style={{...GS.tRow,...gc}}>
          <span style={{fontSize:11,color:"#4b5563"}}>{inv.issuedAt}</span>
          <span style={{fontSize:11,color:"#6366f1",fontWeight:600}}>{inv.invoiceNum||"-"}</span>
          <span style={{fontWeight:500,overflow:"hidden",textOverflow:"ellipsis",whiteSpace:"nowrap"}}>{inv.customerName||"-"}</span>
          <span style={{fontSize:11,color:"#4b5563",overflow:"hidden",textOverflow:"ellipsis",whiteSpace:"nowrap"}}>{(inv.items||[]).map(i=>i.name).join(", ")||"-"}</span>
          <span style={{textAlign:"right",fontWeight:600,color:"#d97706"}}>{won(inv.supplyAmount)}</span>
          <span style={{textAlign:"right",color:"#6b7280"}}>{won(inv.tax)}</span>
          <span style={{textAlign:"right",fontWeight:700}}>{won(inv.totalAmount)}</span>
          <div style={{display:"flex",gap:3,justifyContent:"center"}}><MBtn onClick={()=>setPrv(inv.id)}>미리보기</MBtn><MBtn red onClick={()=>del(inv.id)}>삭제</MBtn></div>
        </div>)}
      </div>
    }
    {addM&&<InvModal customers={customers} invoices={invoices} onClose={()=>setAdd(false)} onSave={d=>{add(d);setAdd(false);}}/>}
    {prv&&<InvPrintModal invoice={prv} onClose={()=>setPrv(null)}/>}
  </div>;
}
function InvModal({customers,invoices,onClose,onSave}){
  const nn=`INV-${new Date().getFullYear()}-${String(invoices.length+1).padStart(4,"0")}`;
  const [f,setF]=useState({invoiceNum:nn,customerName:"",bizNum:"",address:"",items:[{id:gid(),name:"유니폼 단체복",qty:1,unitPrice:"",amount:""}],memo:""});
  const s=(k,v)=>setF(p=>({...p,[k]:v}));
  const addItem=()=>setF(p=>({...p,items:[...p.items,{id:gid(),name:"",qty:1,unitPrice:"",amount:""}]}));
  const updItem=(id,k,v)=>setF(p=>({...p,items:p.items.map(it=>{ if(it.id!==id)return it; const u={...it,[k]:v}; if(k==="qty"||k==="unitPrice")u.amount=Number(u.qty||0)*Number(u.unitPrice||0); return u; })}));
  const delItem=id=>setF(p=>({...p,items:p.items.filter(it=>it.id!==id)}));
  const supAmt=f.items.reduce((a,it)=>a+Number(it.amount||0),0);
  const tax=Math.round(supAmt*0.1); const totAmt=supAmt+tax;
  const fillC=name=>{ const c=customers.find(c=>c.name===name); if(c)setF(p=>({...p,customerName:c.name,bizNum:c.bizNum||"",address:c.address||""})); else s("customerName",name); };
  return <Modal title="세금계산서 발행" onClose={onClose} wide>
    <div style={GS.fGrid}>
      <MFR label="계산서번호"><input style={GS.inp} value={f.invoiceNum} onChange={e=>s("invoiceNum",e.target.value)}/></MFR>
      <MFR label="거래처명 *"><input style={GS.inp} value={f.customerName} onChange={e=>fillC(e.target.value)} list="ic"/><datalist id="ic">{customers.map(c=><option key={c.id} value={c.name}/>)}</datalist></MFR>
      <MFR label="사업자번호"><input style={GS.inp} value={f.bizNum} onChange={e=>s("bizNum",e.target.value)} placeholder="000-00-00000"/></MFR>
      <MFR label="주소"><input style={GS.inp} value={f.address} onChange={e=>s("address",e.target.value)}/></MFR>
    </div>
    <MFR label="품목">
      <div style={{border:"1px solid #d9dde3",borderRadius:7,overflow:"hidden",marginBottom:6}}>
        <div style={{display:"grid",gridTemplateColumns:"1fr 55px 95px 95px 26px",gap:4,padding:"5px 8px",background:"#f3f4f6",fontSize:10,fontWeight:600,color:"#6b7280"}}><span>품목명</span><span>수량</span><span>단가</span><span>금액</span><span></span></div>
        {f.items.map(it=><div key={it.id} style={{display:"grid",gridTemplateColumns:"1fr 55px 95px 95px 26px",gap:4,padding:"4px 8px",borderTop:"1px solid #e5e7eb",alignItems:"center"}}>
          <input style={{...GS.inp,padding:"4px 7px",fontSize:12}} value={it.name} onChange={e=>updItem(it.id,"name",e.target.value)} list="pitems" placeholder="품목명"/>
          <datalist id="pitems">{["유니폼 단체복","용품 라켓","용품 러버","배송비","기타"].map(t=><option key={t} value={t}/>)}</datalist>
          <input type="number" style={{...GS.inp,padding:"4px 6px",fontSize:12,textAlign:"center"}} value={it.qty} onChange={e=>updItem(it.id,"qty",e.target.value)}/>
          <input type="number" style={{...GS.inp,padding:"4px 6px",fontSize:12,textAlign:"right"}} value={it.unitPrice} onChange={e=>updItem(it.id,"unitPrice",e.target.value)}/>
          <span style={{textAlign:"right",fontSize:12,fontWeight:600,color:"#d97706"}}>{fmt(it.amount)}</span>
          <button onClick={()=>delItem(it.id)} style={{width:22,height:22,background:"#fee2e2",border:"none",borderRadius:3,color:"#111827",cursor:"pointer",fontSize:10}}>✕</button>
        </div>)}
      </div>
      <SBtn onClick={addItem} color="#64748b">+ 품목 추가</SBtn>
    </MFR>
    <div style={{background:"#f3f4f6",borderRadius:7,padding:"10px 12px",marginBottom:10}}>
      {[["공급가액",won(supAmt)],["세액(10%)",won(tax)]].map(([l,v])=><div key={l} style={{display:"flex",justifyContent:"space-between",marginBottom:4,fontSize:12}}><span style={{color:"#4b5563"}}>{l}</span><span>{v}</span></div>)}
      <div style={{display:"flex",justifyContent:"space-between",borderTop:"1px solid #d9dde3",paddingTop:6,marginTop:2}}><span style={{fontWeight:700}}>합계금액</span><span style={{fontWeight:700,color:"#d97706",fontSize:14}}>{won(totAmt)}</span></div>
    </div>
    <div style={GS.mBtns}><SBtn onClick={()=>{if(!f.customerName.trim())return;onSave({...f,supplyAmount:supAmt,tax,totalAmount:totAmt});}} color="#d97706" full>발행</SBtn><SBtn onClick={onClose} color="#64748b" full>취소</SBtn></div>
  </Modal>;
}
function InvPrintModal({invoice,onClose}){
  const ref=useRef();
  const hp=()=>{ const s=document.createElement("style"); s.textContent=`@media print{body>*:not(#invp){display:none!important}#invp{display:block!important;position:fixed;top:0;left:0;width:100%;z-index:9999;background:white}@page{margin:15mm;}}`; document.head.appendChild(s); ref.current.id="invp"; window.print(); document.head.removeChild(s); };
  const i=invoice;
  return <Modal title="🧾 세금계산서 미리보기" onClose={onClose} wide>
    <div style={{textAlign:"right",marginBottom:8}}><SBtn onClick={hp} color="#d97706">🖨 인쇄/PDF</SBtn></div>
    <div ref={ref} style={{background:"white",color:"black",padding:20,fontFamily:"'Malgun Gothic',sans-serif",border:"2px solid #000"}}>
      <div style={{textAlign:"center",fontSize:20,fontWeight:700,letterSpacing:4,marginBottom:14,borderBottom:"2px solid black",paddingBottom:7}}>세 금 계 산 서</div>
      <div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:14,marginBottom:10,fontSize:12}}>
        <div><div style={{fontWeight:600,marginBottom:4}}>공급받는자</div><div>상호: {i.customerName}</div><div>사업자번호: {i.bizNum||"-"}</div><div>주소: {i.address||"-"}</div></div>
        <div><div>계산서번호: {i.invoiceNum}</div><div>발행일: {i.issuedAt}</div></div>
      </div>
      <table style={{width:"100%",borderCollapse:"collapse",fontSize:12,marginBottom:10}}>
        <thead><tr style={{background:"#f0f0f0"}}>{["품목","수량","단가","공급가액"].map(h=><td key={h} style={{border:"1px solid #999",padding:"4px 7px",fontWeight:600,textAlign:"center"}}>{h}</td>)}</tr></thead>
        <tbody>{(i.items||[]).map((it,idx)=><tr key={idx}><td style={{border:"1px solid #ddd",padding:"4px 7px"}}>{it.name}</td><td style={{border:"1px solid #ddd",padding:"4px 7px",textAlign:"center"}}>{it.qty}</td><td style={{border:"1px solid #ddd",padding:"4px 7px",textAlign:"right"}}>{fmt(it.unitPrice)}</td><td style={{border:"1px solid #ddd",padding:"4px 7px",textAlign:"right",fontWeight:600}}>{fmt(it.amount)}</td></tr>)}</tbody>
      </table>
      <div style={{textAlign:"right",fontSize:12}}><div>공급가액: {won(i.supplyAmount)}</div><div>세액(10%): {won(i.tax)}</div><div style={{fontWeight:700,fontSize:15,marginTop:4}}>합계금액: {won(i.totalAmount)}</div></div>
      {i.memo&&<div style={{marginTop:10,fontSize:11,color:"#666"}}>비고: {i.memo}</div>}
    </div>
  </Modal>;
}

function MessagesPage({db}){
  const {templates,customers,st,toast_}=db;
  const [addM,setAdd]=useState(false); const [editId,setEdit]=useState(null); const [sendId,setSend]=useState(null); const [cf,setCF]=useState("전체");
  const cats=["전체",...new Set(templates.map(t=>t.category||"기타"))];
  const fil=cf==="전체"?templates:templates.filter(t=>t.category===cf);
  const editT=templates.find(t=>t.id===editId);
  const sendT=templates.find(t=>t.id===sendId);
  const addT=async d=>{ await st([{...d,id:gid()},...templates]); toast_("템플릿 저장!"); };
  const updT=async(id,d)=>{ await st(templates.map(t=>t.id===id?{...t,...d}:t)); toast_("수정!"); };
  const delT=async id=>{ await st(templates.filter(t=>t.id!==id)); toast_("삭제"); };
  const catColors={배송:"#dbeafe",재고:"#fef3c7",결제:"#d1fae5",제작:"#f5f3ff",공지:"#ffffff",기타:"#64748b"};
  return <div>
    <div style={GS.toolbar}>
      <div style={GS.chips}>{cats.map(c=><div key={c} style={{...SI.chip,...(cf===c?SI.chipA:{})}} onClick={()=>setCF(c)}>{c}</div>)}</div>
      <SBtn onClick={()=>setAdd(true)} color="#6366f1" style={{marginLeft:"auto"}}>+ 템플릿 추가</SBtn>
    </div>
    <div style={{display:"grid",gridTemplateColumns:"repeat(auto-fill,minmax(290px,1fr))",gap:12}}>
      {fil.map(t=><div key={t.id} style={{background:"#ffffff",border:"1px solid #e5e7eb",borderRadius:12,padding:14}}>
        <div style={{display:"flex",alignItems:"center",gap:7,marginBottom:8}}>
          <span style={{background:catColors[t.category||"기타"]||"#64748b",color:"white",padding:"2px 7px",borderRadius:4,fontSize:10,fontWeight:600}}>{t.category||"기타"}</span>
          <span style={{fontWeight:600,fontSize:13}}>{t.title}</span>
        </div>
        <div style={{fontSize:12,color:"#4b5563",lineHeight:1.6,whiteSpace:"pre-line",background:"#f3f4f6",borderRadius:6,padding:"7px 9px",maxHeight:80,overflow:"hidden",marginBottom:8}}>{t.body}</div>
        <div style={{display:"flex",gap:4,flexWrap:"wrap",marginBottom:8}}>
          {(t.body.match(/\{[^}]+\}/g)||[]).map(v=><span key={v} style={{background:"#dbeafe",border:"1px solid #3b82f6",color:"#1d4ed8",padding:"1px 6px",borderRadius:3,fontSize:10}}>{v}</span>)}
        </div>
        <div style={{display:"flex",gap:5}}>
          <SBtn onClick={()=>setSend(t.id)} color="#ede9fe">📱 발송</SBtn>
          <SBtn onClick={()=>setEdit(t.id)} color="#dbeafe">수정</SBtn>
          <SBtn onClick={()=>delT(t.id)} color="#fee2e2">삭제</SBtn>
        </div>
      </div>)}
    </div>
    {addM&&<TplModal onClose={()=>setAdd(false)} onSave={d=>{addT(d);setAdd(false);}}/>}
    {editT&&<TplModal initial={editT} onClose={()=>setEdit(null)} onSave={d=>{updT(editId,d);setEdit(null);}}/>}
    {sendT&&<SendMsgModal targets={customers} templates={templates} initTpl={sendT} onClose={()=>setSend(null)}/>}
  </div>;
}
function TplModal({initial,onClose,onSave}){
  const cats=["배송","재고","결제","제작","공지","기타"];
  const [f,setF]=useState({title:"",category:"공지",body:"",...(initial||{})});
  const s=(k,v)=>setF(p=>({...p,[k]:v}));
  const vars=(f.body.match(/\{[^}]+\}/g)||[]);
  return <Modal title={initial?"템플릿 수정":"템플릿 추가"} onClose={onClose}>
    <MFR label="카테고리"><div style={GS.chips}>{cats.map(c=><Chip key={c} active={f.category===c} onClick={()=>s("category",c)}>{c}</Chip>)}</div></MFR>
    <MFR label="제목 *"><input style={GS.inp} value={f.title} onChange={e=>s("title",e.target.value)} placeholder="예) 배송 지연 안내"/></MFR>
    <MFR label="메시지 내용">
      <textarea style={{...GS.inp,height:130,resize:"vertical",lineHeight:1.7}} value={f.body} onChange={e=>s("body",e.target.value)} placeholder="{거래처}, {날짜}, {금액} 등 변수 사용 가능"/>
      <div style={{fontSize:10,color:"#6b7280",marginTop:3}}>💡 <span style={{color:"#1d4ed8"}}>{"{거래처} {날짜} {금액} {송장번호} {내용}"}</span> — 발송 시 치환됩니다</div>
    </MFR>
    {vars.length>0&&<div style={{display:"flex",gap:4,flexWrap:"wrap"}}>{vars.map(v=><span key={v} style={{background:"#dbeafe",border:"1px solid #3b82f6",color:"#1d4ed8",padding:"2px 7px",borderRadius:3,fontSize:10}}>{v}</span>)}</div>}
    <div style={GS.mBtns}><SBtn onClick={()=>{if(!f.title.trim())return;onSave(f);}} color="#6366f1" full>{initial?"수정":"저장"}</SBtn><SBtn onClick={onClose} color="#64748b" full>취소</SBtn></div>
  </Modal>;
}
function SendMsgModal({targets,templates,initTpl,onClose,isBulk=false}){
  const [selTpl,setSelTpl]=useState(initTpl?.id||templates[0]?.id||"");
  const [vars,setVars]=useState({});
  const [body,setBody]=useState("");
  const [phone,setPhone]=useState(!isBulk&&targets[0]?.contact||"");
  const [sent,setSent]=useState(false);
  useEffect(()=>{
    const tpl=templates.find(t=>t.id===selTpl); if(!tpl)return;
    let b=tpl.body; Object.entries(vars).forEach(([k,v])=>{ b=b.replace(new RegExp(`\\{${k}\\}`,"g"),v); }); setBody(b);
  },[selTpl,vars,templates]);
  const tplVars=(templates.find(t=>t.id===selTpl)?.body.match(/\{([^}]+)\}/g)||[]).map(v=>v.slice(1,-1));
  const send=()=>{ const nums=isBulk?targets.map(t=>t.contact).filter(Boolean).join(","):phone; window.open(`sms:${nums}?body=${encodeURIComponent(body)}`,"_blank"); setSent(true); };
  return <Modal title={isBulk?`📨 단체문자(${targets.length}명)`:"💬 문자 발송"} onClose={onClose}>
    {isBulk&&<div style={{background:"#ffffff",borderRadius:7,padding:"7px 10px",marginBottom:10,fontSize:11,color:"#4b5563"}}>수신: {targets.slice(0,5).map(t=>t.name).join(", ")}{targets.length>5&&` 외 ${targets.length-5}명`}</div>}
    {!isBulk&&<MFR label="수신 번호"><input style={GS.inp} placeholder="010-0000-0000" value={phone} onChange={e=>setPhone(e.target.value)}/></MFR>}
    <MFR label="템플릿">
      <div style={{display:"flex",flexWrap:"wrap",gap:4}}>
        {templates.map(t=><div key={t.id} style={{...SI.chip,...(selTpl===t.id?{background:"#312e81",border:"1px solid #6366f1",color:"#c7d2fe"}:{})}} onClick={()=>setSelTpl(t.id)}>{t.title}</div>)}
      </div>
    </MFR>
    {tplVars.length>0&&<MFR label="변수 치환"><div style={{display:"flex",flexDirection:"column",gap:5}}>{tplVars.map(v=><div key={v} style={{display:"flex",alignItems:"center",gap:7}}><span style={{background:"#dbeafe",border:"1px solid #3b82f6",color:"#1d4ed8",padding:"2px 6px",borderRadius:3,fontSize:10,minWidth:65}}>{`{${v}}`}</span><input style={{...GS.inp,flex:1}} placeholder={`${v} 입력`} value={vars[v]||""} onChange={e=>setVars(p=>({...p,[v]:e.target.value}))}/></div>)}</div></MFR>}
    <MFR label="메시지 (수정 가능)">
      <textarea style={{...GS.inp,height:140,resize:"vertical",lineHeight:1.7}} value={body} onChange={e=>setBody(e.target.value)}/>
      <div style={{fontSize:10,color:"#6b7280",marginTop:2}}>{body.length}자</div>
    </MFR>
    {sent&&<div style={{background:"rgba(16,185,129,0.1)",border:"1px solid #059669",borderRadius:6,padding:"7px 10px",color:"#047857",fontSize:12,marginBottom:6}}>✓ SMS 앱으로 연결됩니다. 앱에서 최종 발송해주세요.</div>}
    <div style={GS.mBtns}><SBtn onClick={send} color="#6366f1" full>📱 {isBulk?"단체 ":""}문자 보내기</SBtn><SBtn onClick={onClose} color="#64748b" full>닫기</SBtn></div>
  </Modal>;
}

/* ═══════════════════════════════════════════════════════
   MODULE 0 — 단체복 주문 현황 (GROUP ORDERS TRACKER)
═══════════════════════════════════════════════════════ */

const GO_STEPS = [
  { key:"consulting",  label:"상담중",    color:"#6b7280", bg:"#ffffff" },
  { key:"design_sent", label:"시안확정",  color:"#7c3aed", bg:"#2e1065" },
  { key:"confirmed",   label:"명단접수",  color:"#d97706", bg:"#fef3c7" },
  { key:"producing",   label:"제작중",    color:"#8b5cf6", bg:"#f5f3ff" },
  { key:"ordered",     label:"배송중",    color:"#3b82f6", bg:"#dbeafe" },
  { key:"arrived",     label:"완료",      color:"#059669", bg:"#d1fae5" },
];

const addDaysStr = (dateStr, n) => {
  const d = new Date(dateStr || Date.now());
  d.setDate(d.getDate() + n);
  return d.toISOString().slice(0, 10);
};

const diffDays = (dateStr) => {
  if (!dateStr) return null;
  return Math.ceil((new Date(dateStr) - new Date()) / 86400000);
};

function GroupOrdersPage({ db }) {
  const { groupOrders, customers, uniforms=[], agencies=[], sgo, sag, sus, uSales, toast_ } = db;
  const [viewTab, setViewTab]   = useState("pending");
  const [addMod, setAdd]        = useState(false);
  const [editId, setEditId]     = useState(null);
  const [search, setSearch]     = useState("");
  const [stepFilter, setSF]     = useState("all");
  const [autoSaleMod, setAutoSale] = useState(null); // 입고 완료 시 자동 매출 팝업

  const saveGO = async (next) => { await sgo(next); };

  const addGO = async (data) => {
    // 신규 거래처 자동 등록
    let finalData = { ...data };
    if (data.newAgency?.name?.trim()) {
      const newAg = { id: gid(), name: data.newAgency.name.trim(),
        agType: data.newAgency.agType||"대리점", phone: data.newAgency.phone||"",
        bizNo: data.newAgency.bizNo||"", address:"", manager:"", memo:"" };
      await sag([newAg, ...agencies]);
      finalData = { ...finalData, agencyId: newAg.id, customer: newAg.name, newAgency: null };
    }
    const next = [{ ...finalData, id: gid(), createdAt: td() }, ...groupOrders];
    await saveGO(next); toast_("주문 등록 완료!");
  };
  const updGO = async (id, patch) => {
    const next = groupOrders.map(o => o.id === id ? { ...o, ...patch } : o);
    await saveGO(next);
  };
  const delGO = async (id) => {
    await saveGO(groupOrders.filter(o => o.id !== id));
    toast_("삭제 완료");
  };
  const markArrived = async (id) => {
    await updGO(id, { status: "arrived", arrivedAt: td() });
    toast_("✅ 입고 완료!");
    // 자동 매출 등록 팝업 띄우기
    const order = groupOrders.find(o => o.id === id);
    if (order) setAutoSale(order);
  };
  const exportOrders = () => {
    exportCSV(`단체복주문_${td()}.csv`,
      ["거래처명","유니폼명","수량","발주일","예상납기","D-day","진행상태","입고일","메모"],
      groupOrders.map(o => {
        const dl = diffDays(o.expectedAt);
        const dStr = dl===null?"-":dl<0?`D+${Math.abs(dl)}`:dl===0?"D-Day":`D-${dl}`;
        const st = GO_STEPS.find(s=>s.key===o.status)?.label||o.status;
        return [o.customer||"-",o.uniformName||"-",o.qty||"-",o.orderedAt||"-",o.expectedAt||"-",dStr,st,o.arrivedAt||"-",o.memo||"-"];
      })
    );
    toast_("엑셀 파일 저장!");
  };
  const markStep = async (id, key) => {
    const patch = { status: key };
    if (key === "ordered") {
      const cur = groupOrders.find(o=>o.id===id);
      if (!cur?.orderedAt) patch.orderedAt = td();
      if (!cur?.expectedAt) patch.expectedAt = addDaysStr(td(), 14);
    }
    if (key === "arrived") {
      patch.arrivedAt = td();
      await updGO(id, patch);
      toast_("✅ 입고 완료!");
      // 자동 매출 팝업
      const order = groupOrders.find(o => o.id === id);
      if (order) setAutoSale({ ...order, ...patch });
      return;
    }
    await updGO(id, patch);
    toast_(`${GO_STEPS.find(s=>s.key===key)?.label} 처리`);
  };

  // PENDING: not arrived, sorted by expectedAt asc (nulls last)
  const pending = useMemo(() => {
    return groupOrders
      .filter(o => o.status !== "arrived")
      .filter(o => {
        const ms = stepFilter === "all" || o.status === stepFilter;
        const mq = !search || (o.customer||"").includes(search) || (o.uniformName||"").includes(search);
        return ms && mq;
      })
      .sort((a, b) => {
        if (!a.expectedAt && !b.expectedAt) return 0;
        if (!a.expectedAt) return 1;
        if (!b.expectedAt) return -1;
        return a.expectedAt.localeCompare(b.expectedAt);
      });
  }, [groupOrders, stepFilter, search]);

  // ARRIVED: arrived, sorted by arrivedAt desc
  const arrived = useMemo(() => {
    return groupOrders
      .filter(o => o.status === "arrived")
      .filter(o => !search || (o.customer||"").includes(search) || (o.uniformName||"").includes(search))
      .sort((a, b) => (b.arrivedAt||"").localeCompare(a.arrivedAt||""));
  }, [groupOrders, search]);

  // D-day counts
  const overdueCount  = pending.filter(o => o.expectedAt && diffDays(o.expectedAt) < 0).length;
  const soonCount     = pending.filter(o => o.expectedAt && diffDays(o.expectedAt) >= 0 && diffDays(o.expectedAt) <= 3).length;

  const editOrder = groupOrders.find(o => o.id === editId);
  const isMob = window.innerWidth < 768;

  return (
    <div>
      {/* SUMMARY BANNER */}
      <div style={{ display:"grid", gridTemplateColumns:"1fr 1fr 1fr 1fr", gap:8, marginBottom:14 }}>
        <StatBadge label="전체 미입고" val={groupOrders.filter(o=>o.status!=="arrived").length + "건"} color="#3b82f6"/>
        <StatBadge label="납기 초과" val={overdueCount + "건"} color="#ef4444"/>
        <StatBadge label="3일 이내" val={soonCount + "건"} color="#d97706"/>
        <StatBadge label="입고완료" val={groupOrders.filter(o=>o.status==="arrived").length + "건"} color="#059669"/>
      </div>

      {/* OVERDUE ALERT */}
      {overdueCount > 0 && (
        <div style={{ background:"rgba(239,68,68,0.1)", border:"1px solid #ef4444", borderRadius:10, padding:"10px 14px", marginBottom:12, display:"flex", gap:10, alignItems:"flex-start" }}>
          <span style={{ fontSize:18, flexShrink:0 }}>🚨</span>
          <div>
            <div style={{ fontWeight:600, color:"#b91c1c", fontSize:13 }}>납기 초과 주문!</div>
            <div style={{ fontSize:11, color:"#dc2626", marginTop:2, lineHeight:1.6 }}>
              {pending.filter(o=>o.expectedAt&&diffDays(o.expectedAt)<0).map(o=>`${o.customer} (D+${Math.abs(diffDays(o.expectedAt))})`).join(" · ")}
            </div>
          </div>
        </div>
      )}

      {/* TOOLBAR */}
      <div style={{ display:"flex", gap:8, marginBottom:12, alignItems:"center" }}>
        <input style={{ ...GS.sInp, flex:1, minWidth:0 }} placeholder="거래처명·유니폼명 검색..." value={search} onChange={e=>setSearch(e.target.value)}/>
        <SBtn onClick={exportOrders} color="#0f766e">📊 엑셀</SBtn>
        <SBtn onClick={()=>setAdd(true)} color="#d97706">+ 등록</SBtn>
      </div>

      {/* VIEW TABS */}
      <div style={{ display:"flex", gap:0, marginBottom:0, borderBottom:"1px solid #e5e7eb" }}>
        {[["pending","📋 미입고",pending.length,"#d97706","#ef4444"],["arrived","✅ 입고완료",arrived.length,"#059669","#059669"]].map(([id,label,cnt,active,badge])=>(
          <div key={id} style={{ flex:1, padding:"10px 8px", fontSize:13, fontWeight:500, cursor:"pointer", textAlign:"center",
            color:viewTab===id?"#111827":"#6b7280",
            borderBottom:viewTab===id?`2px solid ${active}`:"2px solid transparent",
            background:viewTab===id?"#ffffff":"transparent"
          }} onClick={()=>setViewTab(id)}>
            {label} <span style={{ background:badge, color:"#111827", borderRadius:10, padding:"1px 6px", fontSize:11, marginLeft:4, fontWeight:700 }}>{cnt}</span>
          </div>
        ))}
      </div>

      {/* PENDING */}
      {viewTab === "pending" && (
        <div style={{ marginTop:12 }}>
          {/* Step filter chips */}
          <div style={{ display:"flex", gap:5, marginBottom:12, flexWrap:"wrap" }}>
            <div style={{ ...SI.chip, ...(stepFilter==="all"?SI.chipA:{}) }} onClick={()=>setSF("all")}>전체</div>
            {GO_STEPS.filter(s=>s.key!=="arrived").map(s=>(
              <div key={s.key} style={{ ...SI.chip, ...(stepFilter===s.key?{ background:s.bg, border:`1px solid ${s.color}`, color:s.color }:{}) }}
                onClick={()=>setSF(s.key)}>{s.label} <span style={{ fontSize:10, opacity:0.7 }}>{groupOrders.filter(o=>o.status===s.key).length}</span></div>
            ))}
          </div>

          {pending.length === 0
            ? <EmptyState icon="🚚" msg="미입고 주문이 없습니다" sub="모든 단체복이 입고 완료되었습니다 🎉"/>
            : isMob
              /* ── 모바일 카드 뷰 ── */
              ? <div style={{ display:"flex", flexDirection:"column", gap:10 }}>
                  {pending.map(o => {
                    const dl = diffDays(o.expectedAt);
                    const st = GO_STEPS.find(s=>s.key===o.status)||GO_STEPS[0];
                    const overdue = dl !== null && dl < 0;
                    const soon    = dl !== null && dl >= 0 && dl <= 3;
                    return (
                      <div key={o.id} style={{ background:"#ffffff", borderRadius:12, border:`1px solid ${overdue?"#ef4444":soon?"#d97706":"#ffffff"}`,
                        padding:14, display:"flex", flexDirection:"column", gap:10 }}>
                        {/* row 1: 거래처 + D-day */}
                        <div style={{ display:"flex", justifyContent:"space-between", alignItems:"center" }}>
                          <div>
                            <div style={{ fontWeight:700, fontSize:15, color:"#111827" }}>{o.customer||"-"}</div>
                            <div style={{ fontSize:12, color:"#4b5563", marginTop:2 }}>{o.uniformName||"-"} {o.qty?`· ${o.qty}벌`:""}</div>
                          </div>
                          <div style={{ textAlign:"right" }}>
                            <div style={{ fontWeight:800, fontSize:20,
                              color:dl===null?"#d9dde3":dl<0?"#ef4444":dl===0?"#f97316":dl<=3?"#d97706":"#6b7280" }}>
                              {dl===null?"-":dl<0?`D+${Math.abs(dl)}`:dl===0?"D-Day":`D-${dl}`}
                            </div>
                            <div style={{ fontSize:10, color:"#6b7280" }}>{o.expectedAt||"납기 미정"}</div>
                          </div>
                        </div>
                        {/* row 2: 발주일 + 상태 */}
                        <div style={{ display:"flex", alignItems:"center", gap:8, flexWrap:"wrap" }}>
                          <span style={{ fontSize:11, color:"#6b7280" }}>발주 {o.orderedAt||"미정"}</span>
                          <select value={o.status} onChange={e=>markStep(o.id,e.target.value)}
                            style={{ background:st.bg, border:`1px solid ${st.color}`, color:st.color, borderRadius:6,
                              padding:"4px 8px", fontSize:12, fontWeight:600, cursor:"pointer", outline:"none", marginLeft:"auto" }}>
                            {GO_STEPS.filter(s=>s.key!=="arrived").map(s=><option key={s.key} value={s.key}>{s.label}</option>)}
                          </select>
                        </div>
                        {o.memo && <div style={{ fontSize:11, color:"#6b7280", background:"#ffffff", borderRadius:6, padding:"5px 8px" }}>{o.memo}</div>}
                        {/* row 3: 버튼 */}
                        <div style={{ display:"flex", gap:8 }}>
                          <SBtn onClick={()=>setEditId(o.id)} color="#dbeafe" full>수정</SBtn>
                          <SBtn onClick={()=>markArrived(o.id)} color="#d1fae5" full>✅ 입고완료</SBtn>
                          <SBtn onClick={()=>delGO(o.id)} color="#fee2e2">🗑</SBtn>
                        </div>
                      </div>
                    );
                  })}
                </div>
              /* ── PC 테이블 뷰 ── */
              : <div style={GS.tbl}>
                  <div style={{ display:"grid", gridTemplateColumns:"120px 130px 1fr 80px 100px 100px 100px 90px 180px", gap:6, padding:"9px 14px", background:"#f3f4f6", fontSize:10, fontWeight:600, color:"#6b7280", textTransform:"uppercase", letterSpacing:"0.4px" }}>
                    <span>거래처명</span><span>유니폼명</span><span>메모</span>
                    <span style={{textAlign:"center"}}>수량</span><span style={{textAlign:"center"}}>발주일</span>
                    <span style={{textAlign:"center"}}>예상납기</span><span style={{textAlign:"center"}}>D-day</span>
                    <span style={{textAlign:"center"}}>상태</span><span style={{textAlign:"center"}}>관리</span>
                  </div>
                  {pending.map(o => {
                    const dl = diffDays(o.expectedAt);
                    const st = GO_STEPS.find(s=>s.key===o.status)||GO_STEPS[0];
                    return (
                      <div key={o.id} style={{ display:"grid", gridTemplateColumns:"120px 130px 1fr 80px 100px 100px 100px 90px 180px",
                        gap:6, padding:"10px 14px", borderTop:"1px solid #e5e7eb", alignItems:"center", fontSize:12,
                        background: dl !== null && dl < 0 ? "rgba(239,68,68,0.06)" : dl !== null && dl <= 3 ? "rgba(245,158,11,0.04)" : "" }}>
                        <span style={{ fontWeight:600, overflow:"hidden", textOverflow:"ellipsis", whiteSpace:"nowrap" }}>{o.customer||"-"}</span>
                        <span style={{ color:"#4b5563", overflow:"hidden", textOverflow:"ellipsis", whiteSpace:"nowrap" }}>{o.uniformName||"-"}</span>
                        <span style={{ fontSize:11, color:"#6b7280", overflow:"hidden", textOverflow:"ellipsis", whiteSpace:"nowrap" }}>{o.memo||"-"}</span>
                        <span style={{ textAlign:"center", fontWeight:600 }}>{o.qty||"-"}벌</span>
                        <span style={{ textAlign:"center", fontSize:11, color:"#4b5563" }}>{o.orderedAt||"미발주"}</span>
                        <span style={{ textAlign:"center", fontSize:11, color:dl!==null&&dl<0?"#ef4444":dl!==null&&dl<=3?"#d97706":"#4b5563" }}>{o.expectedAt||"-"}</span>
                        <span style={{ textAlign:"center", fontWeight:700, fontSize:13,
                          color:dl===null?"#d9dde3":dl<0?"#ef4444":dl===0?"#f97316":dl<=3?"#d97706":"#6b7280" }}>
                          {dl===null?"-":dl<0?`D+${Math.abs(dl)}`:dl===0?"D-Day":`D-${dl}`}
                        </span>
                        <span style={{ textAlign:"center" }}>
                          <select value={o.status} onChange={e=>markStep(o.id,e.target.value)}
                            style={{ background:st.bg, border:`1px solid ${st.color}`, color:st.color, borderRadius:6, padding:"3px 6px", fontSize:11, fontWeight:600, cursor:"pointer", outline:"none", maxWidth:90 }}>
                            {GO_STEPS.filter(s=>s.key!=="arrived").map(s=><option key={s.key} value={s.key}>{s.label}</option>)}
                          </select>
                        </span>
                        <div style={{ display:"flex", gap:4, justifyContent:"center", flexWrap:"wrap" }}>
                          <SBtn onClick={()=>setEditId(o.id)} color="#dbeafe">수정</SBtn>
                          <SBtn onClick={()=>markArrived(o.id)} color="#d1fae5">✅ 입고</SBtn>
                          <SBtn onClick={()=>delGO(o.id)} color="#fee2e2">🗑</SBtn>
                        </div>
                      </div>
                    );
                  })}
                </div>
          }
        </div>
      )}

      {/* ARRIVED */}
      {viewTab === "arrived" && (
        <div style={{ marginTop:12 }}>
          {arrived.length === 0
            ? <EmptyState icon="📦" msg="입고완료 내역이 없습니다"/>
            : isMob
              /* 모바일 카드 */
              ? <div style={{ display:"flex", flexDirection:"column", gap:10 }}>
                  {arrived.map(o => {
                    const onTime = o.expectedAt && o.arrivedAt ? o.arrivedAt <= o.expectedAt : null;
                    return (
                      <div key={o.id} style={{ background:"rgba(16,185,129,0.04)", borderRadius:12, border:"1px solid #e5e7eb", padding:14 }}>
                        <div style={{ display:"flex", justifyContent:"space-between", alignItems:"center", marginBottom:8 }}>
                          <div>
                            <div style={{ fontWeight:700, fontSize:15 }}>{o.customer||"-"}</div>
                            <div style={{ fontSize:12, color:"#4b5563" }}>{o.uniformName||"-"} {o.qty?`· ${o.qty}벌`:""}</div>
                          </div>
                          <div style={{ textAlign:"right" }}>
                            <div style={{ fontWeight:700, color:"#059669", fontSize:14 }}>{o.arrivedAt||"-"}</div>
                            {onTime !== null && <div style={{ fontSize:10, color:onTime?"#047857":"#b91c1c" }}>{onTime?"✓ 정시입고":"⚠ 지연입고"}</div>}
                          </div>
                        </div>
                        <div style={{ fontSize:11, color:"#6b7280", display:"flex", gap:12 }}>
                          <span>발주 {o.orderedAt||"-"}</span>
                          <span>납기예정 {o.expectedAt||"-"}</span>
                        </div>
                        <div style={{ marginTop:8, display:"flex", justifyContent:"flex-end" }}>
                          <SBtn onClick={()=>delGO(o.id)} color="#fee2e2">🗑 삭제</SBtn>
                        </div>
                      </div>
                    );
                  })}
                </div>
              /* PC 테이블 */
              : <div style={GS.tbl}>
                  <div style={{ display:"grid", gridTemplateColumns:"130px 150px 1fr 80px 110px 110px 110px 90px", gap:6, padding:"9px 14px", background:"#f3f4f6", fontSize:10, fontWeight:600, color:"#6b7280", textTransform:"uppercase", letterSpacing:"0.4px" }}>
                    <span>거래처명</span><span>유니폼명</span><span>메모</span><span style={{textAlign:"center"}}>수량</span>
                    <span style={{textAlign:"center"}}>발주일</span><span style={{textAlign:"center"}}>예상납기</span><span style={{textAlign:"center"}}>실제입고일</span><span style={{textAlign:"center"}}>관리</span>
                  </div>
                  {arrived.map(o => {
                    const onTime = o.expectedAt && o.arrivedAt ? o.arrivedAt <= o.expectedAt : null;
                    return (
                      <div key={o.id} style={{ display:"grid", gridTemplateColumns:"130px 150px 1fr 80px 110px 110px 110px 90px", gap:6, padding:"9px 14px", borderTop:"1px solid #e5e7eb", alignItems:"center", fontSize:12, background:"rgba(16,185,129,0.02)" }}>
                        <span style={{ fontWeight:600 }}>{o.customer||"-"}</span>
                        <span style={{ color:"#4b5563" }}>{o.uniformName||"-"}</span>
                        <span style={{ fontSize:11, color:"#6b7280" }}>{o.memo||"-"}</span>
                        <span style={{ textAlign:"center", fontWeight:600 }}>{o.qty||"-"}벌</span>
                        <span style={{ textAlign:"center", fontSize:11, color:"#6b7280" }}>{o.orderedAt||"-"}</span>
                        <span style={{ textAlign:"center", fontSize:11, color:"#6b7280" }}>{o.expectedAt||"-"}</span>
                        <span style={{ textAlign:"center" }}>
                          <span style={{ fontWeight:600, color:"#059669" }}>{o.arrivedAt||"-"}</span>
                          {onTime !== null && <span style={{ marginLeft:5, fontSize:10, color:onTime?"#047857":"#b91c1c" }}>{onTime?"✓ 정시":"⚠ 지연"}</span>}
                        </span>
                        <div style={{ textAlign:"center" }}><SBtn onClick={()=>delGO(o.id)} color="#fee2e2">🗑</SBtn></div>
                      </div>
                    );
                  })}
                </div>
          }
        </div>
      )}

      {/* MODALS */}
      {addMod && <GOModal uniforms={uniforms} agencies={agencies} onClose={()=>setAdd(false)} onSave={d=>{addGO(d);setAdd(false);}}/>}
      {editOrder && <GOModal initial={editOrder} uniforms={uniforms} agencies={agencies} onClose={()=>setEditId(null)}
        onSave={d=>{ updGO(editId,d); setEditId(null); toast_("수정 완료!"); }}/>}
      {autoSaleMod && (
        <AutoSaleModal
          order={autoSaleMod}
          onClose={()=>setAutoSale(null)}
          onSave={async(d)=>{
            await sus([{...d, id:gid()},...(uSales||[])]);
            toast_("🎉 매출 자동 등록 완료!");
            setAutoSale(null);
          }}
          onSkip={()=>setAutoSale(null)}
        />
      )}
    </div>
  );
}

function GOModal({ initial, uniforms=[], agencies=[], onClose, onSave }) {
  // ── 거래처 모드
  const [agMode, setAgMode] = useState(()=>{
    if(initial?.agencyId) return "existing";
    if(initial?.newAgency) return "new";
    return "existing";
  });
  const [agencyId, setAgId]   = useState(initial?.agencyId||"");
  const [newAg, setNewAg]     = useState(initial?.newAgency||{name:"",agType:"대리점",phone:"",bizNo:""});

  // ── 유니폼 항목 (다중)
  const [uItems, setUItems] = useState(()=>{
    if(initial?.uniformItems?.length) return initial.uniformItems;
    const first = uniforms[0];
    return [{lid:gid(), uniformId:first?.id||"", uniformName:first?.name||"", color:"", qty:"", shopPrice: first?Number(first.shopPrice||0):0}];
  });

  const addUItem = () => {
    const f = uniforms[0];
    setUItems(p=>[...p,{lid:gid(),uniformId:f?.id||"",uniformName:f?.name||"",color:"",qty:"",shopPrice:f?Number(f.shopPrice||0):0}]);
  };
  const removeUItem = lid => setUItems(p=>p.filter(x=>x.lid!==lid));
  const updateUItem = (lid,key,val) => setUItems(p=>p.map(x=>{
    if(x.lid!==lid) return x;
    const up = {...x,[key]:val};
    if(key==="uniformId"){
      const u = uniforms.find(u=>u.id===val);
      up.uniformName = u?.name||"";
      up.shopPrice   = u?Number(u.shopPrice||0):0;
    }
    return up;
  }));

  // ── 시안 목록 (DesignTool saves)
  const [saves, setSaves]     = useState([]);
  const [selDesigns, setSelD] = useState(initial?.designs||[]);
  useEffect(()=>{ ld("ds:__saves",[]).then(raw=>{
    const list = raw.map(x=>typeof x==="string"?{key:x,custName:x,savedAt:null}:x);
    setSaves(list);
  }); },[]);
  const toggleDesign = meta => {
    setSelD(p=> p.some(d=>d.key===meta.key)
      ? p.filter(d=>d.key!==meta.key)
      : [...p, meta]
    );
  };

  // ── 기본 필드
  const [status,     setStatus] = useState(initial?.status||"consulting");
  const [contact,    setContact]= useState(initial?.contact||"");
  const [orderedAt,  setOA]     = useState(initial?.orderedAt||"");
  const [expectedAt, setEA]     = useState(initial?.expectedAt||"");
  const [arrivedAt,  setAA]     = useState(initial?.arrivedAt||"");
  const [memo,       setMemo]   = useState(initial?.memo||"");
  const [err,        setErr]    = useState("");

  const handleOrderedAt = v => {
    setOA(v);
    if(v && !initial?.expectedAt) setEA(addDaysStr(v,14));
  };

  // ── 매출 합산 (명단접수 이상)
  const rosterStatuses = ["confirmed","producing","ordered","arrived"];
  const showAmount = rosterStatuses.includes(status);
  const totalQty    = uItems.reduce((a,x)=>a+Number(x.qty||0),0);
  const totalAmount = uItems.reduce((a,x)=>a+Number(x.shopPrice||0)*Number(x.qty||0),0);

  // ── 거래처명 결정
  const resolveCustomer = ()=>{
    if(agMode==="existing"){
      const ag = agencies.find(a=>a.id===agencyId);
      return ag?.name||"";
    }
    if(agMode==="new") return newAg.name.trim();
    return "";
  };

  const handleSave = () => {
    setErr("");
    const cust = resolveCustomer();
    if(!cust){ setErr("거래처명을 입력하거나 선택해주세요."); return; }
    if(uItems.length===0){ setErr("유니폼 항목을 1개 이상 추가해주세요."); return; }
    // uniformName (첫 항목으로 대표), qty (합산)
    const uniformName = uItems.map(x=>x.uniformName).filter(Boolean).join(", ") || "-";
    const qty = totalQty || "";
    onSave({
      customer: cust,
      agencyId: agMode==="existing"?agencyId:"",
      newAgency: agMode==="new"?newAg:null,
      contact, uniformName, uniformItems: uItems,
      qty, amount: totalAmount||"",
      designs: selDesigns,
      status, orderedAt, expectedAt, arrivedAt, memo,
    });
  };

  const tabSt = act => ({padding:"6px 12px",borderRadius:7,fontSize:12,fontWeight:600,cursor:"pointer",border:"none",
    background:act?"#1d4ed8":"#ffffff",color:act?"#fff":"#4b5563"});
  const selSt = {...GS.inp,fontSize:13,padding:"8px 10px"};

  return (
    <Modal title={initial?"주문 수정":"📋 주문 등록"} onClose={onClose} wide>

      {/* ── 거래처 섹션 ── */}
      <div style={{marginBottom:14}}>
        <div style={{fontSize:12,color:"#4b5563",fontWeight:500,marginBottom:8}}>거래처</div>
        <div style={{display:"flex",gap:6,marginBottom:10}}>
          <button style={tabSt(agMode==="existing")} onClick={()=>setAgMode("existing")}>기존 거래처</button>
          <button style={tabSt(agMode==="new")} onClick={()=>setAgMode("new")}>+ 신규 등록</button>
        </div>
        {agMode==="existing" && (
          <div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:8}}>
            <MFR label="거래처 선택">
              <select style={GS.inp} value={agencyId} onChange={e=>setAgId(e.target.value)}>
                <option value="">— 선택 안 함 —</option>
                {agencies.map(a=><option key={a.id} value={a.id}>{a.name}{a.agType?` (${a.agType})`:""}</option>)}
              </select>
            </MFR>
            <MFR label="연락처">
              <input style={GS.inp} value={contact} onChange={e=>setContact(e.target.value)} placeholder="010-0000-0000"/>
            </MFR>
          </div>
        )}
        {agMode==="new" && (
          <div style={{background:"#ffffff",borderRadius:8,padding:"12px",border:"1px solid #e5e7eb",marginBottom:8}}>
            <div style={{fontSize:11,color:"#6b7280",marginBottom:8}}>📋 신규 거래처 — 등록 시 거래처 관리에 자동 저장</div>
            <div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:8}}>
              <MFR label="거래처명 *">
                <input style={GS.inp} value={newAg.name} onChange={e=>setNewAg(p=>({...p,name:e.target.value}))} placeholder="동호회명"/>
              </MFR>
              <MFR label="유형">
                <select style={GS.inp} value={newAg.agType} onChange={e=>setNewAg(p=>({...p,agType:e.target.value}))}>
                  {["대리점","소매점","단체","기타"].map(t=><option key={t}>{t}</option>)}
                </select>
              </MFR>
              <MFR label="연락처">
                <input style={GS.inp} value={newAg.phone} onChange={e=>setNewAg(p=>({...p,phone:e.target.value}))} placeholder="010-0000-0000"/>
              </MFR>
              <MFR label="사업자번호">
                <input style={GS.inp} value={newAg.bizNo||""} onChange={e=>setNewAg(p=>({...p,bizNo:e.target.value}))} placeholder="000-00-00000"/>
              </MFR>
            </div>
          </div>
        )}
      </div>

      {/* ── 유니폼 항목 (다중) ── */}
      <div style={{marginBottom:14}}>
        <div style={{display:"flex",alignItems:"center",justifyContent:"space-between",marginBottom:8}}>
          <span style={{fontSize:12,color:"#4b5563",fontWeight:500}}>유니폼 항목</span>
          <SBtn onClick={addUItem} color="#a7f3d0">+ 항목 추가</SBtn>
        </div>
        {uItems.map((it,idx)=>(
          <div key={it.lid} style={{background:"#ffffff",borderRadius:8,border:"1px solid #d9dde3",padding:"10px 12px",marginBottom:8}}>
            <div style={{display:"flex",gap:8,alignItems:"flex-start",flexWrap:"wrap"}}>
              <div style={{flex:2,minWidth:140}}>
                <div style={{fontSize:10,color:"#6b7280",marginBottom:3}}>유니폼</div>
                <select style={selSt} value={it.uniformId}
                  onChange={e=>updateUItem(it.lid,"uniformId",e.target.value)}>
                  <option value="">직접 입력</option>
                  {uniforms.map(u=><option key={u.id} value={u.id}>{u.name}{u.year?` (${u.year})`:""}</option>)}
                </select>
                {!it.uniformId && (
                  <input style={{...selSt,marginTop:4}} value={it.uniformName}
                    onChange={e=>updateUItem(it.lid,"uniformName",e.target.value)}
                    placeholder="유니폼명 직접 입력"/>
                )}
              </div>
              <div style={{flex:1,minWidth:80}}>
                <div style={{fontSize:10,color:"#6b7280",marginBottom:3}}>색상</div>
                <input style={selSt} value={it.color} onChange={e=>updateUItem(it.lid,"color",e.target.value)} placeholder="예) 레드"/>
              </div>
              <div style={{minWidth:80}}>
                <div style={{fontSize:10,color:"#6b7280",marginBottom:3}}>수량</div>
                <div style={{display:"flex",alignItems:"center",gap:4}}>
                  <button style={{width:28,height:32,background:"#64748b",border:"none",color:"white",borderRadius:5,cursor:"pointer",fontSize:16}} onClick={()=>updateUItem(it.lid,"qty",Math.max(1,Number(it.qty)-1))}>−</button>
                  <input type="number" style={{...selSt,width:56,textAlign:"center"}} value={it.qty} min={1}
                    onChange={e=>updateUItem(it.lid,"qty",Number(e.target.value)||"")}/>
                  <button style={{width:28,height:32,background:"#64748b",border:"none",color:"white",borderRadius:5,cursor:"pointer",fontSize:16}} onClick={()=>updateUItem(it.lid,"qty",Number(it.qty||0)+1)}>+</button>
                </div>
              </div>
              {it.shopPrice>0 && (
                <div style={{minWidth:80}}>
                  <div style={{fontSize:10,color:"#6b7280",marginBottom:3}}>단체복가</div>
                  <div style={{fontSize:12,color:"#d97706",fontWeight:600,paddingTop:8}}>{Number(it.shopPrice).toLocaleString()}원</div>
                </div>
              )}
              {uItems.length>1 && (
                <button onClick={()=>removeUItem(it.lid)} style={{background:"#fee2e2",border:"none",color:"#111827",borderRadius:6,padding:"0 8px",height:32,cursor:"pointer",fontSize:14,alignSelf:"flex-end"}}>✕</button>
              )}
            </div>
          </div>
        ))}
        {/* 명단접수 이상: 매출 합산 */}
        {showAmount && totalQty>0 && (
          <div style={{background:"rgba(245,158,11,0.08)",border:"1px solid #d97706",borderRadius:8,padding:"10px 14px",display:"flex",justifyContent:"space-between",alignItems:"center"}}>
            <span style={{fontSize:12,color:"#4b5563"}}>단체복가 기준 매출 합산</span>
            <div style={{textAlign:"right"}}>
              <div style={{fontSize:14,fontWeight:700,color:"#92400e"}}>{totalAmount.toLocaleString()}원</div>
              <div style={{fontSize:10,color:"#6b7280"}}>총 {totalQty}벌</div>
            </div>
          </div>
        )}
      </div>

      {/* ── 시안 불러오기 ── */}
      <div style={{marginBottom:14}}>
        <div style={{fontSize:12,color:"#4b5563",fontWeight:500,marginBottom:8}}>
          등판 시안 연결
          <span style={{fontSize:10,color:"#9ca3af",marginLeft:6}}>(등판 시안 제작에서 저장된 시안 선택)</span>
        </div>
        {saves.length===0
          ? <div style={{fontSize:11,color:"#9ca3af",padding:"8px 12px",background:"#ffffff",borderRadius:6}}>저장된 시안 없음 — 등판 시안 제작 탭에서 먼저 저장해주세요</div>
          : (
            <div style={{display:"flex",flexWrap:"wrap",gap:6}}>
              {saves.map(sv=>{
                const sel = selDesigns.some(d=>d.key===sv.key);
                return (
                  <div key={sv.key} onClick={()=>toggleDesign(sv)}
                    style={{padding:"6px 10px",borderRadius:7,cursor:"pointer",border:`1px solid ${sel?"#8b5cf6":"#d9dde3"}`,
                      background:sel?"rgba(139,92,246,0.15)":"#ffffff",fontSize:11,
                      color:sel?"#6d28d9":"#4b5563",userSelect:"none"}}>
                    {sel?"☑":"☐"} {sv.custName}
                    {sv.savedAt && <span style={{fontSize:9,color:"#9ca3af",marginLeft:4}}>{sv.savedAt}</span>}
                  </div>
                );
              })}
            </div>
          )
        }
        {selDesigns.length>0 && (
          <div style={{marginTop:6,fontSize:11,color:"#6d28d9"}}>
            ✓ 선택된 시안: {selDesigns.map(d=>d.custName).join(", ")}
          </div>
        )}
      </div>

      {/* ── 진행 상태 ── */}
      <MFR label="진행 상태">
        <div style={GS.chips}>
          {GO_STEPS.map(st=>(
            <div key={st.key} style={{padding:"4px 9px",borderRadius:6,cursor:"pointer",fontSize:11,fontWeight:500,userSelect:"none",
              background:status===st.key?st.bg:"#ffffff",
              border:`1px solid ${status===st.key?st.color:"#d9dde3"}`,
              color:status===st.key?st.color:"#4b5563"
            }} onClick={()=>setStatus(st.key)}>{st.label}</div>
          ))}
        </div>
      </MFR>

      {/* ── 날짜 ── */}
      <div style={{display:"grid",gridTemplateColumns:initial?"1fr 1fr 1fr":"1fr 1fr",gap:10,marginBottom:4}}>
        <MFR label="발주일">
          <input type="date" style={GS.inp} value={orderedAt} onChange={e=>handleOrderedAt(e.target.value)}/>
        </MFR>
        <MFR label="예상 납기일 (발주 후 14일 자동)">
          <input type="date" style={GS.inp} value={expectedAt} onChange={e=>setEA(e.target.value)}/>
        </MFR>
        {initial && (
          <MFR label="실제 입고일">
            <input type="date" style={GS.inp} value={arrivedAt} onChange={e=>setAA(e.target.value)}/>
          </MFR>
        )}
      </div>

      {/* ── 메모 ── */}
      <MFR label="메모">
        <textarea style={{...GS.inp,height:52,resize:"vertical"}} value={memo}
          onChange={e=>setMemo(e.target.value)} placeholder="색상 옵션, 특이사항, 등판 내용 등"/>
      </MFR>

      {err && <div style={{color:"#dc2626",fontSize:12,marginBottom:8,padding:"6px 10px",background:"rgba(239,68,68,0.1)",borderRadius:6}}>⚠️ {err}</div>}

      <div style={GS.mBtns}>
        <SBtn onClick={handleSave} color="#d97706" full>{initial?"수정 저장":"등록"}</SBtn>
        <SBtn onClick={onClose} color="#64748b" full>취소</SBtn>
      </div>
    </Modal>
  );
}

/* ═══════════════════════════════════════════════════════
   자동 매출 등록 팝업
═══════════════════════════════════════════════════════ */
function AutoSaleModal({ order, onClose, onSave, onSkip }) {
  // uniformItems 기반 매출 자동계산
  const autoSales = (order.uniformItems||[]).reduce((a,x)=>a+Number(x.shopPrice||0)*Number(x.qty||0), 0);
  const autoDetail = (order.uniformItems||[]).length>0
    ? (order.uniformItems||[]).map(x=>`${x.uniformName||x.uniformId} ${x.color?`(${x.color})`:""}${x.qty?` ${x.qty}벌`:""}`.trim()).join(" / ")
    : `${order.uniformName||""} ${order.qty||""}벌 입고완료`;

  const [f, setF] = useState({
    date:    td(),
    customer: order.customer || "",
    itemName: order.uniformName || "",
    orderType: "단체복 등판 제작",
    detail:  autoDetail,
    sales:   order.amount ? String(order.amount) : (autoSales>0?String(autoSales):""),
    cost:    "",
    payMethod: "계좌이체",
    paid:    false,
    memo:    order.memo || "",
    type:    "uniform",
    source:  "단체복주문",
  });
  const s = (k,v) => setF(p=>({...p,[k]:v}));
  const profit = Number(f.sales||0) - Number(f.cost||0);

  return (
    <Modal title="🎉 입고 완료 — 매출 자동 등록" onClose={onSkip} wide>
      {/* 주문 요약 */}
      <div style={{background:"rgba(16,185,129,0.08)",border:"1px solid #059669",borderRadius:10,padding:"12px 14px",marginBottom:16}}>
        <div style={{display:"flex",alignItems:"center",gap:8,marginBottom:6}}>
          <span style={{fontSize:20}}>✅</span>
          <span style={{fontWeight:700,fontSize:14,color:"#047857"}}>입고 완료!</span>
        </div>
        <div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:4,fontSize:12,color:"#4b5563"}}>
          <span>거래처: <b style={{color:"#111827"}}>{order.customer}</b></span>
          <span>유니폼: <b style={{color:"#111827"}}>{order.uniformName||"-"}</b></span>
          <span>수량: <b style={{color:"#111827"}}>{order.qty||"-"}벌</b></span>
          <span>입고일: <b style={{color:"#111827"}}>{td()}</b></span>
        </div>
      </div>

      <div style={{fontSize:12,color:"#4b5563",marginBottom:12,display:"flex",alignItems:"center",gap:6}}>
        <span style={{fontSize:16}}>💡</span>
        매출 정보를 입력하고 <b style={{color:"#111827"}}>매출 등록</b>을 누르면 매출 관리에 자동 반영됩니다.
      </div>

      <div style={GS.fGrid}>
        <MFR label="날짜"><input type="date" style={GS.inp} value={f.date} onChange={e=>s("date",e.target.value)}/></MFR>
        <MFR label="거래처명"><input style={GS.inp} value={f.customer} onChange={e=>s("customer",e.target.value)}/></MFR>
      </div>
      <MFR label="거래내역">
        <input style={GS.inp} value={f.detail} onChange={e=>s("detail",e.target.value)}/>
      </MFR>
      <div style={GS.fGrid}>
        <MFR label="매출액 (원)">
          <input type="number" style={GS.inp} value={f.sales} onChange={e=>s("sales",e.target.value)} placeholder="0"/>
        </MFR>
        <MFR label="원가 (원)">
          <input type="number" style={GS.inp} value={f.cost} onChange={e=>s("cost",e.target.value)} placeholder="0"/>
        </MFR>
      </div>
      {(f.sales||f.cost) && (
        <div style={{display:"flex",justifyContent:"space-between",background:"#f3f4f6",borderRadius:8,padding:"8px 14px",marginBottom:10}}>
          <span style={{fontSize:12,color:"#6b7280"}}>순이익</span>
          <span style={{fontWeight:700,fontSize:14,color:profit>=0?"#059669":"#ef4444"}}>{won(profit)}</span>
        </div>
      )}
      <div style={GS.fGrid}>
        <MFR label="결제수단">
          <select style={GS.inp} value={f.payMethod} onChange={e=>s("payMethod",e.target.value)}>
            {PAY_METHODS.map(m=><option key={m}>{m}</option>)}
          </select>
        </MFR>
        <MFR label="입금여부">
          <div style={GS.chips}>
            <Chip active={f.paid} onClick={()=>s("paid",true)} green>✓ 입금완료</Chip>
            <Chip active={!f.paid} onClick={()=>s("paid",false)} red>미수금</Chip>
          </div>
        </MFR>
      </div>

      <div style={GS.mBtns}>
        <SBtn onClick={()=>onSave(f)} color="#059669" full>✅ 매출 등록</SBtn>
        <SBtn onClick={onSkip} color="#64748b" full>나중에 등록</SBtn>
      </div>
    </Modal>
  );
}

/* ═══════════════════════════════════════════════════════
   🏓 티봇(TiBot) — 플로팅 AI 사용가이드 챗봇
═══════════════════════════════════════════════════════ */
const TIBOT_SYSTEM = `당신은 "티봇(TiBot)" — 티밸런스 관리 시스템 전문 도우미입니다.
티밸런스는 탁구 단체복 주문·재고·매출·거래처를 통합 관리하는 웹앱입니다.

## 메뉴 및 기능

🚚 단체복 주문 현황: 상담중→시안발송→주문확정→발주완료→제작중→입고완료 단계 관리. 발주일 입력 시 납기일 자동 +14일. 입고완료 시 매출 자동 등록 팝업. D-day/엑셀 내보내기.

📅 납기일 캘린더: 월별 그리드, 🔴납기초과 🟡3일이내 🔵진행중 🟢완료 도트 표시. 날짜 클릭 시 상세.

🎨 등판 시안 제작: 목업 이미지 업로드+드래그&드롭, 텍스트/로고 레이어, 폰트 커스텀 업로드, PNG 다운로드/클립보드 복사, 거래처별 저장.

📦 재고 관리: 유니폼(년도 필터, 재고없는순/품절사이즈순, 바뷰) + 용품(카테고리별) + 입출고이력 + 대리점관리. 구글시트 CSV 드래그&드롭 임포트. Firebase Storage 이미지 저장. 유니폼 등록 시 판매단가/매입단가 입력 가능(매출 자동계산에 사용).

📊 매출 관리: 대시보드(월별 차트+인기 유니폼 랭킹 연간/월간), 유니폼/용품 매출 탭, 미수금 탭, 엑셀 내보내기. 단품판매 시 유니폼 선택→사이즈 선택→수량 입력하면 매출액/원가 자동계산.

📋 주문·명단 관리: 목록/칸반 뷰 전환, 주문서 등록, 상의/하의 별도 명단(성명·등이름·등번호·사이즈·수량), A4 가로 인쇄.

🏢 거래처 관리: 카드뷰(유형/지역 필터), 단체문자 발송, CSV 임포트/엑셀 내보내기, 거래처 템플릿.

💳 입금 확인: 미수금/입금완료 필터, 미수금 문자 자동작성(SMS 앱 연동), 엑셀 내보내기.

🧾 세금계산서: 거래처 자동완성, 품목 추가, 공급가액+세액(10%) 자동계산, PDF 인쇄.

💬 메시지 템플릿: 카테고리별 관리, {거래처}{날짜}{금액} 변수 치환, SMS 발송.

🔔 알림 벨: 납기초과·3일이내·미수금 실시간 알림, 클릭 시 해당 페이지 이동.

## 로그인
카카오 로그인 권장. 전화번호 로그인 가능(데모 인증번호: 1234).

## 공통
Firebase Firestore 영구저장. URL 해시로 새로고침 후 탭 유지(#inventory 등). 모바일 하단탭바. 다크테마.

## 답변 스타일
친근하고 실용적으로. 기능 위치는 메뉴명(이모지 포함)으로. 단계별 설명 시 번호 목록. 간결하게 핵심만.`;

const TIBOT_QUICK = [
  { icon:"🚚", text:"단체복 주문 등록 방법" },
  { icon:"📦", text:"재고 CSV 가져오는 방법" },
  { icon:"🎨", text:"등판 시안 만드는 방법" },
  { icon:"💳", text:"미수금 문자 보내는 방법" },
  { icon:"📊", text:"단품 매출 자동계산 방법" },
  { icon:"🧾", text:"세금계산서 발행 방법" },
];

function TiBotFloat({ open, onToggle, isMobile }) {
  const botBottom = isMobile ? 76 : 24;
  const winBottom = isMobile ? 76 : 90;
  return (
    <>
      {open && (
        <div className="tibot-window" style={{
          position:"fixed",
          bottom: winBottom,
          right: isMobile ? 0 : 24,
          width: isMobile ? "100vw" : 380,
          height: isMobile ? `calc(100vh - ${winBottom}px)` : 560,
          background:"#ffffff",
          border: isMobile ? "none" : "1px solid #e5e7eb",
          borderRadius: isMobile ? "20px 20px 0 0" : 18,
          display:"flex", flexDirection:"column",
          overflow:"hidden", zIndex:1000,
          boxShadow:"0 24px 64px rgba(15,23,42,0.10), 0 0 0 1px rgba(15,23,42,0.10)",
        }}>
          <TiBotWindow onClose={onToggle}/>
        </div>
      )}
      <button className="tibot-fab" onClick={onToggle} style={{
        position:"fixed", bottom: botBottom, right: 24,
        width:52, height:52, borderRadius:"50%",
        background: open ? "#64748b" : "#2563eb",
        border:"none", cursor:"pointer",
        fontSize: open ? 20 : 26,
        display:"flex", alignItems:"center", justifyContent:"center",
        zIndex:1001,
        boxShadow: open ? "0 4px 16px rgba(0,0,0,0.4)" : "0 6px 24px rgba(37,99,235,0.55)",
        transition:"all 0.2s ease", color:"white",
      }} title={open ? "챗봇 닫기" : "티봇 — 사용가이드 AI"}>
        {open ? "✕" : "🏓"}
      </button>
      {!open && <TiBotTooltip />}
    </>
  );
}

function TiBotTooltip() {
  const [visible, setVisible] = useState(true);
  useEffect(() => { const t = setTimeout(() => setVisible(false), 4000); return () => clearTimeout(t); }, []);
  if (!visible) return null;
  return (
    <div style={{
      position:"fixed", bottom:88, right:82,
      background:"#ffffff", border:"1px solid #3b82f6",
      borderRadius:10, padding:"8px 12px",
      fontSize:12, color:"#1d4ed8", fontWeight:500,
      zIndex:1001, whiteSpace:"nowrap",
      boxShadow:"0 4px 16px rgba(15,23,42,0.10)", pointerEvents:"none",
      animation:"tibot-fadein 0.3s ease",
    }}>
      🏓 사용법이 궁금하면 물어보세요!
      <div style={{
        position:"absolute", bottom:-6, right:16,
        width:10, height:10, background:"#ffffff",
        border:"1px solid #3b82f6", borderTop:"none", borderLeft:"none",
        transform:"rotate(45deg)",
      }}/>
    </div>
  );
}

function TiBotWindow({ onClose }) {
  const [messages, setMessages] = useState([{
    role:"assistant",
    content:"안녕하세요! **티봇(TiBot)** 🏓입니다.\n티밸런스 사용법이라면 뭐든지 물어보세요!",
  }]);
  const [input, setInput] = useState("");
  const [loading, setLoading] = useState(false);
  const [showQuick, setShowQuick] = useState(true);
  const bottomRef = useRef(null);
  const inputRef  = useRef(null);

  useEffect(() => { bottomRef.current?.scrollIntoView({ behavior:"smooth" }); }, [messages, loading]);

  const send = useCallback(async (text) => {
    const t = (text || input).trim();
    if (!t || loading) return;
    setInput(""); setShowQuick(false);
    const next = [...messages, { role:"user", content:t }];
    setMessages(next);
    setLoading(true);
    try {
      const res = await fetch("https://api.anthropic.com/v1/messages", {
        method:"POST",
        headers:{ "Content-Type":"application/json" },
        body: JSON.stringify({
          model:"claude-sonnet-4-20250514",
          max_tokens:1000,
          system: TIBOT_SYSTEM,
          messages: next.map(m=>({ role:m.role, content:m.content })),
        }),
      });
      const data = await res.json();
      const reply = data.content?.[0]?.text || "응답을 받지 못했습니다.";
      setMessages(p => [...p, { role:"assistant", content:reply }]);
    } catch {
      setMessages(p => [...p, { role:"assistant", content:"⚠️ 오류가 발생했습니다. 잠시 후 다시 시도해주세요." }]);
    } finally {
      setLoading(false);
      setTimeout(() => inputRef.current?.focus(), 80);
    }
  }, [input, messages, loading]);

  const handleKey = e => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); send(); } };
  const reset = () => {
    setMessages([{ role:"assistant", content:"안녕하세요! **티봇(TiBot)** 🏓입니다.\n티밸런스 사용법이라면 뭐든지 물어보세요!" }]);
    setShowQuick(true); setInput("");
  };

  return (
    <>
      <div style={{
        display:"flex", alignItems:"center", justifyContent:"space-between",
        padding:"13px 16px", borderBottom:"1px solid #e5e7eb",
        background:"#ffffff", flexShrink:0,
      }}>
        <div style={{ display:"flex", alignItems:"center", gap:10 }}>
          <div style={{ width:34, height:34, borderRadius:10, background:"#1d4ed8", display:"flex", alignItems:"center", justifyContent:"center", fontSize:18, boxShadow:"0 3px 10px rgba(15,23,42,0.10)" }}>🏓</div>
          <div>
            <div style={{ fontSize:13, fontWeight:700, color:"#111827", letterSpacing:"-0.3px" }}>티봇 TiBot</div>
            <div style={{ display:"flex", alignItems:"center", gap:4, marginTop:1 }}>
              <span style={{ width:6, height:6, borderRadius:"50%", background:"#059669", boxShadow:"0 0 5px #059669", animation:"tibot-pulse 2s infinite", display:"block" }}/>
              <span style={{ fontSize:10, color:"#6b7280" }}>사용가이드 AI</span>
            </div>
          </div>
        </div>
        <div style={{ display:"flex", gap:5 }}>
          <button onClick={reset} style={{ background:"rgba(255,255,255,0.05)", border:"1px solid #d9dde3", color:"#6b7280", borderRadius:7, padding:"4px 9px", cursor:"pointer", fontSize:11 }}>↺</button>
          <button onClick={onClose} style={{ background:"rgba(255,255,255,0.05)", border:"1px solid #d9dde3", color:"#6b7280", borderRadius:7, padding:"4px 9px", cursor:"pointer", fontSize:16, lineHeight:1 }}>✕</button>
        </div>
      </div>

      <div style={{ flex:1, overflowY:"auto", padding:"14px 14px 8px", display:"flex", flexDirection:"column", gap:10, scrollbarWidth:"thin", scrollbarColor:"#ffffff transparent" }}>
        {messages.map((m, i) => <TiBotBubble key={i} msg={m} />)}
        {loading && (
          <div style={{ display:"flex", gap:8, alignItems:"flex-start" }}>
            <TiBotAvatar />
            <div style={{ background:"#ffffff", borderRadius:"4px 12px 12px 12px", border:"1px solid #d9dde3", padding:"11px 14px", display:"flex", gap:4, alignItems:"center" }}>
              {[0,1,2].map(j => <span key={j} style={{ width:6, height:6, borderRadius:"50%", background:"#3b82f6", display:"block", animation:`tibot-bounce 1.2s ${j*0.2}s infinite` }}/>)}
            </div>
          </div>
        )}
        {showQuick && !loading && (
          <div style={{ marginTop:4 }}>
            <div style={{ fontSize:10, color:"#9ca3af", textAlign:"center", marginBottom:7 }}>자주 묻는 질문</div>
            <div style={{ display:"grid", gridTemplateColumns:"1fr 1fr", gap:5 }}>
              {TIBOT_QUICK.map((q,i) => (
                <button key={i} onClick={()=>send(q.text)} style={{
                  background:"rgba(30,41,59,0.8)", border:"1px solid #d9dde3", borderRadius:9,
                  padding:"8px 9px", color:"#4b5563", fontSize:10, cursor:"pointer",
                  textAlign:"left", lineHeight:1.4, transition:"all 0.15s",
                  display:"flex", alignItems:"flex-start", gap:5,
                }}
                  onMouseEnter={e=>{e.currentTarget.style.background="rgba(59,130,246,0.12)";e.currentTarget.style.borderColor="#3b82f6";e.currentTarget.style.color="#1d4ed8";}}
                  onMouseLeave={e=>{e.currentTarget.style.background="rgba(30,41,59,0.8)";e.currentTarget.style.borderColor="#d9dde3";e.currentTarget.style.color="#4b5563";}}
                >
                  <span style={{ fontSize:12, flexShrink:0 }}>{q.icon}</span>
                  <span>{q.text}</span>
                </button>
              ))}
            </div>
          </div>
        )}
        <div ref={bottomRef}/>
      </div>

      <div style={{ padding:"10px 12px 14px", borderTop:"1px solid #e5e7eb", background:"#ffffff", flexShrink:0 }}>
        <div style={{ display:"flex", gap:7, alignItems:"flex-end", background:"#ffffff", border:"1px solid #d9dde3", borderRadius:12, padding:"7px 7px 7px 12px" }}>
          <textarea ref={inputRef} value={input} onChange={e=>setInput(e.target.value)} onKeyDown={handleKey}
            placeholder="사용법을 물어보세요... (Enter 전송)" disabled={loading} rows={1}
            style={{ flex:1, background:"transparent", border:"none", color:"#111827", fontSize:13, outline:"none", resize:"none", lineHeight:1.5, maxHeight:80, overflowY:"auto", fontFamily:"inherit" }}
            onInput={e=>{ e.target.style.height="auto"; e.target.style.height=Math.min(e.target.scrollHeight,80)+"px"; }}
          />
          <button onClick={()=>send()} disabled={loading || !input.trim()} style={{
            width:32, height:32, borderRadius:9, border:"none",
            background: input.trim()&&!loading ? "#2563eb" : "#64748b",
            color:"white", cursor:input.trim()&&!loading?"pointer":"default",
            fontSize:14, display:"flex", alignItems:"center", justifyContent:"center",
            flexShrink:0, transition:"all 0.15s",
            boxShadow: input.trim()&&!loading ? "0 3px 10px rgba(37,99,235,0.45)" : "none",
          }}>{loading?"⏳":"↑"}</button>
        </div>
        <div style={{ fontSize:10, color:"#64748b", textAlign:"center", marginTop:6 }}>티밸런스 AI 가이드 · 답변은 참고용입니다</div>
      </div>
    </>
  );
}

function TiBotAvatar() {
  return (
    <div style={{ width:28, height:28, borderRadius:8, flexShrink:0, background:"#1d4ed8", display:"flex", alignItems:"center", justifyContent:"center", fontSize:14, boxShadow:"0 2px 8px rgba(15,23,42,0.10)" }}>🏓</div>
  );
}

function TiBotBubble({ msg }) {
  const isBot = msg.role === "assistant";
  const parseText = (text) => {
    const parts = [];
    text.split("\n").forEach((line, li) => {
      if (li > 0) parts.push(<br key={`br${li}`}/>);
      line.split(/(\*\*[^*]+\*\*|`[^`]+`)/g).forEach((seg, si) => {
        if (seg.startsWith("**") && seg.endsWith("**"))
          parts.push(<strong key={`${li}${si}`} style={{ color:"#111827", fontWeight:700 }}>{seg.slice(2,-2)}</strong>);
        else if (seg.startsWith("`") && seg.endsWith("`"))
          parts.push(<code key={`${li}${si}`} style={{ background:"#f3f4f6", borderRadius:4, padding:"1px 4px", fontSize:11, color:"#1d4ed8", fontFamily:"monospace" }}>{seg.slice(1,-1)}</code>);
        else parts.push(seg);
      });
    });
    return parts;
  };
  return (
    <div className="tibot-msg" style={{ display:"flex", flexDirection:isBot?"row":"row-reverse", gap:7, alignItems:"flex-start" }}>
      {isBot && <TiBotAvatar />}
      <div style={{
        maxWidth:"80%",
        background: isBot ? "#ffffff" : "#2563eb",
        borderRadius: isBot ? "4px 12px 12px 12px" : "12px 4px 12px 12px",
        border: isBot ? "1px solid #d9dde3" : "none",
        padding:"10px 13px", fontSize:12, color:isBot?"#374151":"white",
        lineHeight:1.65,
        boxShadow: isBot ? "none" : "0 3px 14px rgba(37,99,235,0.3)",
      }}>
        {parseText(msg.content)}
      </div>
      {!isBot && (
        <div style={{ width:28, height:28, borderRadius:8, flexShrink:0, background:"#64748b", border:"1px solid #9ca3af", display:"flex", alignItems:"center", justifyContent:"center", fontSize:13 }}>👤</div>
      )}
    </div>
  );
}
