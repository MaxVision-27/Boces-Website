// BarryTech Repair Lab — part-name (Supabase Edge Function).
// The staff page sends a part's link; this opens the page and returns
// its title, so the part's name fills in. Browsers can't read other
// sites' pages, so this runs on the server. When a store blocks it the
// site guesses the name from the link and the student checks it.
// Only a signed-in admin or student (x-staff-token) can call it.
// SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are provided by Supabase.
import { createClient } from 'npm:@supabase/supabase-js@2';

const db = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!);
const cors = {
    'Access-Control-Allow-Origin': 'https://btrepairlabs.com',
    'Access-Control-Allow-Headers': 'authorization, apikey, content-type, x-staff-token',
    'Access-Control-Allow-Methods': 'POST, OPTIONS'
};
const reply = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { ...cors, 'Content-Type': 'application/json' } });

async function sha256(text: string) {
    const bytes = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)));
    return [...bytes].map(b => b.toString(16).padStart(2, '0')).join('');
}

const decode = (s: string) => s
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCharCode(parseInt(n, 16)))
    .replace(/&quot;/g, '"').replace(/&apos;|&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');

// Public web pages only: no IP addresses or local names.
// ponytail: checks the name, not where it resolves or redirects to; fine for a staff-only title fetch.
function publicUrl(raw: string) {
    try {
        const url = new URL(raw);
        const host = url.hostname.toLowerCase();
        if (!['http:', 'https:'].includes(url.protocol) || !host.includes('.') || /^[\d.]+$|:|\.(local|internal|localhost)$/.test(host)) return null;
        return url;
    } catch { return null; }
}

Deno.serve(async req => {
    if (req.method === 'OPTIONS') return new Response('ok', { headers: cors });
    if (req.method !== 'POST') return reply({ name: null }, 405);

    const token = req.headers.get('x-staff-token') || '';
    const { data: session } = await db.from('staff_sessions').select('role')
        .eq('token_hash', await sha256(token)).gt('expires_at', new Date().toISOString()).maybeSingle();
    if (!token || !session || !['admin', 'tech'].includes(session.role)) return reply({ name: null }, 401);

    const { url: raw } = await req.json().catch(() => ({}));
    const url = typeof raw === 'string' ? publicUrl(raw) : null;
    if (!url) return reply({ name: null }, 400);

    try {
        const res = await fetch(url, {
            signal: AbortSignal.timeout(6000),
            headers: { 'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131 Safari/537.36', 'Accept-Language': 'en-US' }
        });
        const html = (await res.text()).slice(0, 500_000);
        const raw = html.match(/<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']+)/i)?.[1]
            || html.match(/<span[^>]+id=["']productTitle["'][^>]*>([^<]+)/i)?.[1]
            || html.match(/<title[^>]*>([^<]+)/i)?.[1] || '';
        let name = decode(raw).replace(/\s+/g, ' ').trim()
            .replace(/^Amazon\.com\s*:\s*/i, '').replace(/\s*:\s*[^:]*$/, m => /amazon/i.test(url.hostname) ? '' : m)
            .split(/\s+\|\s+/)[0].slice(0, 300);
        // Block pages ("Robot Check", "Access Denied") aren't names.
        if (!res.ok || /robot|captcha|denied|sorry|just a moment/i.test(name)) name = '';
        return reply({ name: name || null });
    } catch {
        return reply({ name: null });
    }
});
