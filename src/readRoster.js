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
