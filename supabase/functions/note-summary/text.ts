// AI에 보낼 본문과 받은 요약을 다듬는다.

// 링크 주소는 AI에 보내지 않는다. [이름](주소)는 이름만 남기고, 그냥 적은 주소는 뺀다(앱의 linkParts가 링크로 보는 것과 같음)
const noLinks = (t: string) => t.replace(/\[([^\]]*)\]\(https?:\/\/[^\s)]+\)/g, "$1").replace(/https?:\/\/[^\s<>]+/g, "").trim();

const TITLES = /^(원장|선생|선생님|의사|과장|교수|전문의|님)$/;

// deno-lint-ignore no-explicit-any
export function bodyText(sections: any, doctor = ""): string {
  const names = [doctor.trim(), ...doctor.split(/\s+/)].filter((n) => n.length >= 2 && !TITLES.test(n));
  const hide = (t: string) => names.reduce((s, n) => s.split(n).join(""), t);
  const out: string[] = [];
  for (const s of Array.isArray(sections) ? sections : []) {
    const items = (Array.isArray(s?.items) ? s.items : []).map((i: unknown) => hide(noLinks(String(i ?? "")))).filter(Boolean);
    if (items.length) out.push("## " + hide(noLinks(String(s?.h ?? ""))) + "\n" + items.map((i: string) => "- " + i).join("\n"));
  }
  return out.join("\n\n");
}

// 최대 3줄. 글머리표와 이모지를 뺀다. 숫자로 시작하는 줄(날짜 등)은 그대로 둔다
export function summaryLines(text: unknown): string {
  return String(text ?? "").split("\n")
    .map((l) => l.replace(/\p{Emoji_Presentation}|\p{Extended_Pictographic}\u{FE0F}/gu, "").replace(/^\s*[-•*·]\s+/, "").trim())
    .filter(Boolean).slice(0, 3).join("\n");
}
