// find-links: お店のホームページを開き、そこに載っている Instagram のリンクを返す(Supabase の Edge Function)
//   送る: { url: "https://..." }   返す: { instagram: ["https://www.instagram.com/xxx/", ...] }
// AI は使わず、ページに実際に書かれているリンクだけを拾う。
//
// なぜ中継が要るか: アプリ(ブラウザ)からは、よそのサイトの中身を読めないため。
//
// 必要な Secrets: ALLOWED_EMAILS(read-photo と同じもの。ここに書いた人は回数の上限なし。他のログイン中の人は1日20回まで)
// 関数の設定: 「Verify JWT」はオフにする(この関数の中で、ログイン中の本人かを自分で確かめるため)

const ALLOWED = (Deno.env.get("ALLOWED_EMAILS") ?? "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
const SUPABASE_URL = Deno.env.get("SUPABASE_URL") ?? "";
const MAX_BYTES = 1_500_000;

// グルメサイトなどのページには、そのサイト自身の Instagram が載っているので、調べない
const PORTALS = /(^|\.)(tabelog\.com|hotpepper\.jp|gnavi\.co\.jp|retty\.me|google\.[a-z.]+|goo\.gl|facebook\.com|instagram\.com|x\.com|twitter\.com|youtube\.com|tiktok\.com)$/i;
// ページの下に自動で付く、ホームページ作成サービスなどのアカウント
const NOT_SHOP = new Set(["p", "reel", "reels", "stories", "explore", "tv", "accounts", "share", "sharer", "direct", "about", "legal", "developer", "instagram", "wix", "jimdo", "jimdo_jp", "shopify", "baseec", "thebase", "stores.jp", "stores_jp", "ameba_official", "squarespace", "wordpressdotcom"]);

function cors(req: Request) {
  const o = req.headers.get("origin") ?? "";
  const ok = /^https:\/\/kinotake-b\.github\.io$/.test(o) || /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(o);
  return {
    "Access-Control-Allow-Origin": ok ? o : "https://kinotake-b.github.io",
    "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Vary": "Origin",
  };
}
function json(req: Request, status: number, body: unknown) {
  return new Response(JSON.stringify(body), { status, headers: { ...cors(req), "Content-Type": "application/json" } });
}
async function userEmail(req: Request): Promise<string | null> {
  const auth = req.headers.get("authorization") ?? "";
  const apikey = req.headers.get("apikey") ?? "";
  if (!auth.startsWith("Bearer ") || !SUPABASE_URL) return null;
  const r = await fetch(`${SUPABASE_URL}/auth/v1/user`, { headers: { Authorization: auth, apikey } });
  if (!r.ok) return null;
  const u = await r.json();
  return String(u.email ?? "").toLowerCase() || null;
}

// 外の普通のホームページだけを開く(サーバーの内側の住所は開かない)
function safeUrl(t: string, base?: string): URL | null {
  try {
    const u = new URL(t, base);
    const h = u.hostname.toLowerCase();
    if (!/^https?:$/.test(u.protocol) || u.port || u.username || u.password) return null;
    if (!/\.[a-z][a-z0-9-]+$/.test(h) || /\.(local|localhost|internal|lan|home)$/.test(h)) return null;
    return u;
  } catch { return null; }
}

async function readSome(r: Response): Promise<string> {
  const reader = r.body?.getReader();
  if (!reader) return "";
  const dec = new TextDecoder();
  let text = "", n = 0;
  while (n < MAX_BYTES) {
    const { done, value } = await reader.read();
    if (done) break;
    n += value.length;
    text += dec.decode(value, { stream: true });
  }
  await reader.cancel().catch(() => {});
  return text;
}

function pickInstagram(html: string): string[] {
  const found = new Map<string, string>();
  const text = html.replace(/\\\//g, "/");
  for (const m of text.matchAll(/(?<![A-Za-z0-9-])instagram\.com\/([A-Za-z0-9._]{1,30})/gi)) {
    const name = m[1].replace(/\.+$/, "");
    const key = name.toLowerCase();
    if (name.length < 2 || NOT_SHOP.has(key) || /\.(js|php|css)$/.test(key)) continue;
    if (!found.has(key)) found.set(key, `https://www.instagram.com/${name}/`);
  }
  return [...found.values()].slice(0, 5);
}

// 本人(ALLOWED_EMAILS)以外は、1日の回数を数える。数えるのは Supabase の関数 use_quota(ログイン中の本人の権限で呼ぶ。秘密の鍵は使わない)
// 返す: null=使ってよい / それ以外=止める理由(アプリの画面にそのまま出る)
async function checkQuota(req: Request): Promise<{ status: number; error: string } | null> {
  const auth = req.headers.get("authorization") ?? "";
  const apikey = req.headers.get("apikey") ?? "";
  try {
    const r = await fetch(`${SUPABASE_URL}/rest/v1/rpc/use_quota`, {
      method: "POST",
      headers: { Authorization: auth, apikey, "Content-Type": "application/json" },
      body: JSON.stringify({ p_fn: "find-links" }),
    });
    if (!r.ok) return { status: 500, error: "回数の確認ができませんでした(Supabase の SQL が実行済みか確かめてください)" };
    const q = await r.json();
    if (q && q.ok === true) return null;
    if (q && q.reason === "all") return { status: 429, error: "今日は、みんなで使えるお店のリンク探しの回数がいっぱいになりました。明日(日本時間の0時すぎ)にまた使えます" };
    return { status: 429, error: "今日はここまでです。お店のリンク探しは1日20回までです。明日(日本時間の0時すぎ)にまた使えます" };
  } catch {
    return { status: 500, error: "回数の確認ができませんでした" };
  }
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors(req) });
  if (req.method !== "POST") return json(req, 405, { error: "POSTで呼んでください" });

  const email = await userEmail(req);
  if (!email) return json(req, 401, { error: "ログインが必要です" });

  let body: { url?: string };
  try { body = await req.json(); } catch { return json(req, 400, { error: "送られた内容が読めません" }); }
  let url = safeUrl(String(body.url ?? "").slice(0, 500));
  if (!url) return json(req, 400, { error: "ホームページのURLが正しくありません" });
  if (!ALLOWED.includes(email)) {
    const q = await checkQuota(req);
    if (q) return json(req, q.status, { error: q.error });
  }

  try {
    const signal = AbortSignal.timeout(8000);
    for (let hop = 0; hop < 5; hop++) {
      if (PORTALS.test(url.hostname)) return json(req, 200, { instagram: [], portal: true });
      const r: Response = await fetch(url, { redirect: "manual", signal, headers: { "User-Agent": "Mozilla/5.0 (compatible; cafe-note)", "Accept": "text/html" } });
      if (r.status >= 300 && r.status < 400) {
        await r.body?.cancel();
        const next = safeUrl(r.headers.get("location") ?? "", url.href);
        if (!next) break;
        url = next;
        continue;
      }
      if (!r.ok || !/text\/html|xhtml/i.test(r.headers.get("content-type") ?? "")) {
        await r.body?.cancel();
        return json(req, 502, { error: "ホームページを読めませんでした", detail: String(r.status) });
      }
      return json(req, 200, { instagram: pickInstagram(await readSome(r)) });
    }
    return json(req, 502, { error: "ホームページを読めませんでした", detail: "転送が多すぎます" });
  } catch (e) {
    return json(req, 502, { error: "ホームページを読めませんでした", detail: String(e).slice(0, 160) });
  }
});
