// 명단 이미지를 Claude 가 읽어서 공장 주문서 표의 줄로 돌려준다. 키는 이 브라우저(localStorage)에만 둔다.
import Anthropic from "@anthropic-ai/sdk";
import { jsonSchemaOutputFormat } from "@anthropic-ai/sdk/helpers/json-schema";

const KEY = "tb:anthropicKey";
export const getKey = () => localStorage.getItem(KEY) || "";
export const setKey = k => k ? localStorage.setItem(KEY, k.trim()) : localStorage.removeItem(KEY);

const str = { type: "string" };
const schema = {
  type: "object", additionalProperties: false, required: ["rows", "skipped"],
  properties: {
    rows: { type: "array", items: {
      type: "object", additionalProperties: false, required: ["kor", "eng", "no", "size", "qty", "note", "unsure"],
      properties: { kor: str, eng: str, no: str, size: str, qty: { type: "integer" }, note: str, unsure: { type: "boolean" } },
    } },
    skipped: { type: "array", items: str },
  },
};

const PROMPT = `이 이미지는 탁구 유니폼 단체 주문 명단입니다. 사람 한 명을 한 줄로 옮겨 주세요.

- kor: 한글 이름. 없으면 빈 문자열.
- eng: 등에 들어갈 영문 이름. 없으면 빈 문자열.
- no: 등번호. 없으면 빈 문자열.
- size: 사이즈 숫자만 (예: "105"). 사이즈별로 묶여 있으면 그 묶음의 사이즈를 넣습니다. 없으면 빈 문자열.
- qty: 수량. 적혀 있지 않으면 1.
- note: 그 사람 줄의 비고에 적힌 내용 그대로. 없으면 빈 문자열.
- unsure: 글자가 흐리거나 잘려서 이름이나 사이즈를 확신할 수 없으면 true.

이 이름은 옷에 그대로 인쇄됩니다. 철자, 띄어쓰기, 마침표, 대소문자를 이미지에 적힌 그대로 옮기고, 고치거나 채워 넣거나 번역하지 마세요. 이미지에 있는 순서를 지키고 한 사람도 빠뜨리지 마세요.
합계, 안내 문구, 표 밖의 메모처럼 사람 줄이 아닌 글은 skipped 에 한 줄씩 그대로 넣어 주세요.`;

// dataUrl: "data:image/jpeg;base64,...."
export const readRosterImage = async dataUrl => {
  const [, media_type, data] = dataUrl.match(/^data:(image\/\w+);base64,(.+)$/);
  const client = new Anthropic({ apiKey: getKey(), dangerouslyAllowBrowser: true });
  const res = await client.messages.parse({
    model: "claude-opus-5-6",
    max_tokens: 16000,
    output_config: { effort: "medium", format: jsonSchemaOutputFormat(schema) },
    messages: [{ role: "user", content: [{ type: "image", source: { type: "base64", media_type, data } }, { type: "text", text: PROMPT }] }],
  });
  if (res.stop_reason !== "end_turn" || !res.parsed_output) throw new Error("읽기를 끝내지 못했어요 (" + res.stop_reason + ")");
  return res.parsed_output;
};

// 실패 이유를 사람이 읽을 말로
export const explain = e =>
  e instanceof Anthropic.AuthenticationError ? "API 키가 맞지 않아요. 키를 다시 넣어 주세요."
  : e instanceof Anthropic.PermissionDeniedError ? "이 키로는 쓸 수 없어요. 키의 권한을 확인해 주세요."
  : e instanceof Anthropic.RateLimitError ? "요청이 너무 많아요. 잠시 뒤에 다시 해 주세요."
  : e instanceof Anthropic.APIConnectionError ? "인터넷 연결을 확인해 주세요."
  : e instanceof Anthropic.APIError ? (/credit balance/i.test(e.message) ? "API 충전 금액이 부족해요. Anthropic Console 의 Billing 에서 충전해 주세요." : "읽지 못했어요: " + e.message)
  : "읽지 못했어요: " + (e?.message || e);

const layerSchema = {
  type: "object", additionalProperties: false, required: ["items"],
  properties: { items: { type: "array", items: {
    type: "object", additionalProperties: false, required: ["isText", "text"],
    properties: { isText: { type: "boolean" }, text: str },
  } } },
};
const LAYER_PROMPT = `탁구 유니폼 등판 시안에 들어 있는 그림 조각들을 순서대로 보냅니다. 조각마다 하나씩, 보낸 순서대로 items 에 답해 주세요.

- isText: 조각이 한 줄짜리 평범한 글자(사람 이름, 동호회 이름, 영문 이니셜, 숫자)뿐이면 true. 심벌·마크가 같이 있거나, 꾸며 그린 로고 글씨이거나, 두 줄 이상이거나, 글자가 아니면 false.
- text: isText 가 true 일 때 그 글자. false 면 빈 문자열.

이 글자는 옷에 그대로 인쇄됩니다. 철자, 마침표, 대소문자를 보이는 그대로 옮기고 고치거나 번역하지 마세요. 글자 사이가 눈에 띄게 벌어져 있으면 그 자리에 띄어쓰기를 한 칸 넣어 주세요 (예: "공 혜 정"). 확신이 없으면 isText 를 false 로 두세요.`;

// 등판의 그림 조각들이 글자인지, 글자면 무엇인지 읽는다. dataUrls: 회색 바탕에 올린 JPEG 들
export const readLayerTexts = async dataUrls => {
  const client = new Anthropic({ apiKey: getKey(), dangerouslyAllowBrowser: true });
  const res = await client.messages.parse({
    model: "claude-opus-5-6",
    max_tokens: 8000,
    output_config: { effort: "medium", format: jsonSchemaOutputFormat(layerSchema) },
    messages: [{ role: "user", content: [
      ...dataUrls.map(u => ({ type: "image", source: { type: "base64", media_type: "image/jpeg", data: u.split(",")[1] } })),
      { type: "text", text: LAYER_PROMPT },
    ] }],
  });
  if (res.stop_reason !== "end_turn" || !res.parsed_output) throw new Error("읽기를 끝내지 못했어요 (" + res.stop_reason + ")");
  if (res.parsed_output.items.length !== dataUrls.length) throw new Error("그림 수와 답의 수가 달라요");
  return res.parsed_output.items;
};
