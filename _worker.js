const COOKIE = "dta_admin";
const SESSION_DAYS = 7;
const MAX_FLYER_BYTES = 8 * 1024 * 1024;
const MAX_GALLERY_BYTES = 8 * 1024 * 1024;
const MAX_VIDEO_BYTES = 50 * 1024 * 1024;
const ALLOWED_VIDEO_TYPES = new Set(["video/mp4", "video/webm"]);
const ALLOWED_FLYER_TYPES = new Set(["image/jpeg", "image/png", "image/webp"]);

function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...headers } });
}
function randomToken() {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return Array.from(bytes, b => b.toString(16).padStart(2, "0")).join("");
}
async function sha256(value) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, "0")).join("");
}
function cookieValue(request) {
  const raw = request.headers.get("Cookie") || "";
  const match = raw.match(new RegExp("(?:^|;\\s*)" + COOKIE + "=([^;]+)"));
  return match ? match[1] : "";
}
function cookieHeader(value, maxAge) {
  return `${COOKIE}=${value}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${maxAge}`;
}
function flyerUrl(key) {
  return key ? `/media/${key.split("/").map(encodeURIComponent).join("/")}` : null;
}
async function requireAdmin(request, env) {
  if (!env.DB) return false;
  const token = cookieValue(request);
  if (!token) return false;
  const hash = await sha256(token);
  const row = await env.DB.prepare("SELECT token_hash FROM sessions WHERE token_hash = ? AND expires_at > datetime('now')").bind(hash).first();
  return !!row;
}
async function advanceBracketRounds(db, tournamentId, bracket, startOrder) {
  let roundOrder = startOrder;
  const roundNames = { 2: "Last 16", 3: "Quarter-Final", 4: "Semi-Final", 5: "Final", 6: "Champion" };
  while (true) {
    const roundRows = await db.prepare("SELECT * FROM tournament_bracket_matches WHERE tournament_id=? AND bracket_type=? AND round_order=? ORDER BY match_order").bind(tournamentId, bracket, roundOrder).all();
    const matches = roundRows.results || [];
    if (!matches.length || !matches.every(x => x.player1_score !== null && x.player2_score !== null)) return;
    const winners = matches.map(x => Number(x.player1_score) > Number(x.player2_score) ? x.player1_name : x.player2_name);
    if (winners.length <= 1) return;
    const nextOrder = roundOrder + 1;
    const nextName = roundNames[nextOrder] || "Next Round";
    const statements = [];
    for (let i = 0; i < winners.length; i += 2) {
      const p1 = winners[i], p2 = winners[i + 1];
      if (!p2) return;
      statements.push(db.prepare("INSERT INTO tournament_bracket_matches (tournament_id,bracket_type,round_order,round_name,match_order,player1_name,player2_name,player1_score,player2_score) VALUES (?,?,?,?,?,?,?,?,?)")
        .bind(tournamentId, bracket, nextOrder, nextName, i / 2 + 1, p1, p2,
          p2.toUpperCase() === "BYE" ? 1 : (p1.toUpperCase() === "BYE" ? 0 : null),
          p2.toUpperCase() === "BYE" ? 0 : (p1.toUpperCase() === "BYE" ? 1 : null)));
    }
    await db.batch(statements);
    roundOrder = nextOrder;
  }
}
async function seedEvents(db) {
  const count = await db.prepare("SELECT COUNT(*) AS n FROM tournaments").first();
  if (count && count.n > 0) return;
  const rows = [
    ["Open Charlies","Charlies","2026-11-29","10:00","27/64","€10.00","Singles","https://dartsspace.com/nl/tournaments/20127"],
    ["B6 Darts Tournament","B6 Hotel Restaurante","2027-01-17","10:00","12/64","€10.00","Singles","https://dartsspace.com/nl/tournaments/20210"],
    ["'T Elfde Gebod Open Darts Tournament","'T Elfde Gebod","2027-01-23","14:00","5/32","€10.00","Singles","https://dartsspace.com/nl/tournaments/20250"],
    ["Open Manifesto 2027","Manifesto","2027-01-31","10:00","12/64","€10.00","Singles","https://dartsspace.com/nl/tournaments/20211"]
  ];
  const stmt = db.prepare("INSERT INTO tournaments (name,venue,event_date,event_time,registrations,entry_fee,format,registration_url,status) VALUES (?,?,?,?,?,?,?,?, 'published')");
  for (const row of rows) await stmt.bind(...row).run();
}
async function api(request, env) {
  if (!env.DB) return json({ error: "Database binding ontbreekt. Voeg de D1-binding met naam DB toe in Cloudflare Settings > Bindings." }, 503);
  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS tournament_gallery (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    tournament_id INTEGER NOT NULL,
    media_key TEXT NOT NULL,
    media_type TEXT NOT NULL CHECK(media_type IN ('winner','photo')),
    caption TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    FOREIGN KEY (tournament_id) REFERENCES tournaments(id) ON DELETE CASCADE
  )`).run();
  const galleryColumns = await env.DB.prepare("PRAGMA table_info(tournament_gallery)").all();
  if (!(galleryColumns.results || []).some(column => column.name === "media_format")) {
    await env.DB.prepare("ALTER TABLE tournament_gallery ADD COLUMN media_format TEXT NOT NULL DEFAULT 'image'").run();
  }
  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS tournament_results (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    tournament_id INTEGER NOT NULL,
    player_name TEXT NOT NULL,
    position INTEGER NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    FOREIGN KEY (tournament_id) REFERENCES tournaments(id) ON DELETE CASCADE
  )`).run();
  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS tournament_bracket_matches (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    tournament_id INTEGER NOT NULL,
    bracket_type TEXT NOT NULL CHECK(bracket_type IN ('winners','losers')),
    round_order INTEGER NOT NULL,
    round_name TEXT NOT NULL,
    match_order INTEGER NOT NULL,
    player1_name TEXT NOT NULL,
    player2_name TEXT NOT NULL,
    player1_score INTEGER,
    player2_score INTEGER,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    FOREIGN KEY (tournament_id) REFERENCES tournaments(id) ON DELETE CASCADE
  )`).run();
  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS analytics_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    visitor_hash TEXT NOT NULL,
    event_type TEXT NOT NULL,
    page TEXT NOT NULL DEFAULT '',
    target TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  )`).run();
  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS guestbook_messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    country TEXT NOT NULL DEFAULT '',
    message TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','approved')),
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  )`).run();
  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS sponsor_ads (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    website_url TEXT NOT NULL DEFAULT '',
    media_key TEXT NOT NULL,
    display_order INTEGER NOT NULL DEFAULT 0,
    active INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  )`).run();
  const url = new URL(request.url);
  const path = url.pathname;
  if (request.method === "POST" && path === "/api/analytics/track") {
    let body; try { body = await request.json(); } catch { return json({ok:false},400); }
    const type = body.type === "click" ? "click" : body.type === "pageview" ? "pageview" : "";
    if (!type) return json({ok:false},400);
    const existingVisitor = request.headers.get("Cookie")?.match(/(?:^|;\\s*)dta_visitor=([a-f0-9]{32,64})/)?.[1];
    const rawId = existingVisitor || randomToken();
    const visitorHash = await sha256(rawId);
    const page = String(body.page || "/").slice(0,180);
    const target = String(body.target || "").slice(0,180);
    await env.DB.prepare("INSERT INTO analytics_events (visitor_hash,event_type,page,target) VALUES (?,?,?,?)").bind(visitorHash,type,page,target).run();
    const headers = existingVisitor ? {} : { "set-cookie": `dta_visitor=${rawId}; Path=/; Max-Age=31536000; Secure; SameSite=Lax` };
    return json({ok:true},200,headers);
  }

  if (request.method === "GET" && path === "/api/guestbook") {
    const { results } = await env.DB.prepare("SELECT id,name,country,message,created_at FROM guestbook_messages WHERE status='approved' ORDER BY created_at DESC LIMIT 100").all();
    return json({ messages: results || [] }, 200, { "cache-control": "public, max-age=30" });
  }
  if (request.method === "POST" && path === "/api/guestbook") {
    let body; try { body = await request.json(); } catch { return json({error:"Ongeldige aanvraag."},400); }
    if (String(body.website || "").trim()) return json({ok:true});
    const name = String(body.name || "").trim();
    const country = String(body.country || "").trim();
    const message = String(body.message || "").trim();
    if (name.length < 2 || name.length > 60 || country.length > 60 || message.length < 5 || message.length > 600) {
      return json({error:"Controleer je naam, land en bericht. Het bericht mag maximaal 600 tekens bevatten."},400);
    }
    const recent = await env.DB.prepare("SELECT COUNT(*) AS n FROM guestbook_messages WHERE created_at >= datetime('now','-1 hour')").first();
    if ((recent?.n || 0) >= 30) return json({error:"Het gastenboek ontvangt momenteel veel berichten. Probeer het later opnieuw."},429);
    await env.DB.prepare("INSERT INTO guestbook_messages (name,country,message,status) VALUES (?,?,?,'pending')").bind(name,country,message).run();
    return json({ok:true,pending:true});
  }

  if (request.method === "GET" && path === "/api/gallery") {
    const { results } = await env.DB.prepare("SELECT g.id,g.tournament_id,g.media_type,g.media_format,g.caption,g.media_key,t.name AS tournament_name,t.event_date AS date FROM tournament_gallery g JOIN tournaments t ON t.id=g.tournament_id WHERE t.status='published' ORDER BY t.event_date DESC, CASE g.media_type WHEN 'winner' THEN 0 ELSE 1 END, g.id DESC").all();
    return json({ photos: (results || []).map(x => ({ ...x, url: flyerUrl(x.media_key) })) }, 200, { "cache-control": "public, max-age=60" });
  }
  if (request.method === "GET" && path === "/api/results") {
    const { results } = await env.DB.prepare("SELECT r.tournament_id, r.player_name, r.position, t.name AS tournament_name, t.event_date AS date FROM tournament_results r JOIN tournaments t ON t.id=r.tournament_id WHERE t.status='published' ORDER BY t.event_date DESC, r.position ASC").all();
    return json({ results: results || [] }, 200, { "cache-control": "public, max-age=60" });
  }

  if (request.method === "GET" && path === "/api/tournament-brackets") {
    const { results } = await env.DB.prepare(`SELECT m.id,m.tournament_id,m.bracket_type,m.round_order,m.round_name,m.match_order,m.player1_name,m.player2_name,m.player1_score,m.player2_score,t.name AS tournament_name,t.event_date AS date
      FROM tournament_bracket_matches m JOIN tournaments t ON t.id=m.tournament_id
      WHERE t.status='published' AND m.player1_score IS NOT NULL AND m.player2_score IS NOT NULL AND UPPER(m.player1_name) <> 'BYE' AND UPPER(m.player2_name) <> 'BYE'
      ORDER BY t.event_date DESC,m.bracket_type,m.round_order,m.match_order`).all();
    return json({ matches: results || [] }, 200, { "cache-control": "public, max-age=60" });
  }

  if (request.method === "GET" && path === "/api/sponsors") {
    const { results } = await env.DB.prepare("SELECT id,name,website_url,display_order,media_key FROM sponsor_ads WHERE active=1 ORDER BY display_order ASC,id ASC").all();
    return json({ sponsors: (results || []).map(item => ({ ...item, image_url: flyerUrl(item.media_key) })) }, 200, { "cache-control": "public, max-age=60" });
  }

  if (request.method === "GET" && path === "/api/events") {
    await seedEvents(env.DB);
    const { results } = await env.DB.prepare("SELECT id,name,venue,event_date AS date,event_time AS time,registrations,entry_fee AS fee,format,registration_url AS url,flyer_key FROM tournaments WHERE status='published' ORDER BY event_date,event_time").all();
    return json({ events: (results || []).map(event => ({ ...event, flyer_url: flyerUrl(event.flyer_key) })) }, 200, { "cache-control": "public, max-age=60" });
  }
  if (request.method === "POST" && path === "/api/login") {
    if (!env.ADMIN_PASSWORD || !env.ADMIN_USERNAME) return json({ error: "Admin secrets zijn nog niet ingesteld in Cloudflare." }, 503);
    let body; try { body = await request.json(); } catch { return json({ error: "Ongeldige aanvraag." }, 400); }
    if (body.username !== env.ADMIN_USERNAME || typeof body.password !== "string" || body.password !== env.ADMIN_PASSWORD) return json({ error: "Gebruikersnaam of wachtwoord is onjuist." }, 401);
    const token = randomToken(), hash = await sha256(token);
    const expiry = new Date(Date.now() + SESSION_DAYS * 86400000).toISOString().replace("T"," ").slice(0,19);
    await env.DB.prepare("INSERT INTO sessions (token_hash,expires_at) VALUES (?,?)").bind(hash, expiry).run();
    return json({ ok: true }, 200, { "set-cookie": cookieHeader(token, SESSION_DAYS * 86400) });
  }
  if (request.method === "POST" && path === "/api/logout") {
    const token = cookieValue(request);
    if (token) await env.DB.prepare("DELETE FROM sessions WHERE token_hash = ?").bind(await sha256(token)).run();
    return json({ ok: true }, 200, { "set-cookie": cookieHeader("", 0) });
  }
  if (request.method === "GET" && path === "/api/me") return json({ authenticated: await requireAdmin(request, env) });

  // Publicly serve only objects stored under the flyers/ prefix.
  if (path.startsWith("/media/") && request.method === "GET") {
    if (!env.BUCKET) return new Response("Media storage is not configured.", { status: 503 });
    let key;
    try { key = path.slice("/media/".length).split("/").map(decodeURIComponent).join("/"); }
    catch { return new Response("Invalid media path.", { status: 400 }); }
    if ((!key.startsWith("flyers/") && !key.startsWith("gallery/") && !key.startsWith("sponsors/")) || key.includes("..")) return new Response("Not found.", { status: 404 });
    const object = await env.BUCKET.get(key);
    if (!object) return new Response("Not found.", { status: 404 });
    const headers = new Headers();
    object.writeHttpMetadata(headers);
    headers.set("etag", object.httpEtag);
    headers.set("cache-control", "public, max-age=86400");
    headers.set("x-content-type-options", "nosniff");
    return new Response(object.body, { headers });
  }

  if (!await requireAdmin(request, env)) return json({ error: "Niet ingelogd." }, 401);
  if (request.method === "GET" && path === "/api/admin/sponsors") {
    const { results } = await env.DB.prepare("SELECT id,name,website_url,display_order,active,media_key,created_at FROM sponsor_ads ORDER BY display_order ASC,id ASC").all();
    return json({ sponsors: (results || []).map(item => ({ ...item, image_url: flyerUrl(item.media_key) })) });
  }
  if (request.method === "POST" && path === "/api/admin/sponsors") {
    if (!env.BUCKET) return json({error:"De R2-binding BUCKET ontbreekt in Cloudflare."},503);
    const form = await request.formData();
    const name = String(form.get("name") || "").trim().slice(0,100);
    const website = String(form.get("website_url") || "").trim().slice(0,500);
    const order = Math.max(0, Math.min(999, Number(form.get("display_order") || 0)));
    const file = form.get("image");
    if (!name) return json({error:"Vul de naam van de sponsor in."},400);
    if (website && !/^https?:\/\//i.test(website)) return json({error:"De website moet beginnen met http:// of https://."},400);
    if (!file || typeof file.arrayBuffer !== "function") return json({error:"Kies eerst een reclameafbeelding."},400);
    if (!ALLOWED_FLYER_TYPES.has(file.type)) return json({error:"Gebruik een JPG-, PNG- of WebP-afbeelding."},415);
    if (file.size > MAX_GALLERY_BYTES) return json({error:"De afbeelding is groter dan 8 MB."},413);
    const ext = file.type === "image/jpeg" ? "jpg" : file.type === "image/png" ? "png" : "webp";
    const key = `sponsors/${randomToken()}.${ext}`;
    await env.BUCKET.put(key, await file.arrayBuffer(), { httpMetadata: { contentType: file.type } });
    const active = String(form.get("active")) === "0" ? 0 : 1;
await env.DB.prepare("INSERT INTO sponsor_ads (name,website_url,media_key,display_order,active) VALUES (?,?,?,?,?)").bind(name,website,key,order,active).run();
  }
  const sponsorRoute = path.match(/^\/api\/admin\/sponsors\/(\d+)$/);
  if (sponsorRoute && request.method === "PUT") {
    const id = Number(sponsorRoute[1]);
    const existing = await env.DB.prepare("SELECT media_key FROM sponsor_ads WHERE id=?").bind(id).first();
    if (!existing) return json({error:"Sponsoradvertentie niet gevonden."},404);
    const form = await request.formData();
    const name = String(form.get("name") || "").trim().slice(0,100);
    const website = String(form.get("website_url") || "").trim().slice(0,500);
    const orderValue = Number(form.get("display_order") || 0);
    const order = Number.isFinite(orderValue) ? Math.max(0, Math.min(999, orderValue)) : 0;
    const active = String(form.get("active")) === "0" ? 0 : 1;
    const file = form.get("image");
    if (!name) return json({error:"Vul de naam van de sponsor in."},400);
    if (website && !/^https?:\/\//i.test(website)) return json({error:"De website moet beginnen met http:// of https://."},400);
    let mediaKey = existing.media_key;
    if (file && typeof file.arrayBuffer === "function" && file.size > 0) {
      if (!env.BUCKET) return json({error:"De R2-binding BUCKET ontbreekt in Cloudflare."},503);
      if (!ALLOWED_FLYER_TYPES.has(file.type)) return json({error:"Gebruik een JPG-, PNG- of WebP-afbeelding."},415);
      if (file.size > MAX_GALLERY_BYTES) return json({error:"De afbeelding is groter dan 8 MB."},413);
      const ext = file.type === "image/jpeg" ? "jpg" : file.type === "image/png" ? "png" : "webp";
      mediaKey = `sponsors/${randomToken()}.${ext}`;
      await env.BUCKET.put(mediaKey, await file.arrayBuffer(), { httpMetadata: { contentType: file.type } });
      if (existing.media_key) await env.BUCKET.delete(existing.media_key);
    }
    await env.DB.prepare("UPDATE sponsor_ads SET name=?,website_url=?,display_order=?,active=?,media_key=? WHERE id=?").bind(name,website,order,active,mediaKey,id).run();
    return json({ok:true,image_url:flyerUrl(mediaKey)});
  }
  if (sponsorRoute && request.method === "DELETE") {
    const id = Number(sponsorRoute[1]);
    const item = await env.DB.prepare("SELECT media_key FROM sponsor_ads WHERE id=?").bind(id).first();
    if (!item) return json({error:"Sponsoradvertentie niet gevonden."},404);
    if (env.BUCKET) await env.BUCKET.delete(item.media_key);
    await env.DB.prepare("DELETE FROM sponsor_ads WHERE id=?").bind(id).run();
    return json({ok:true});
  }
  if (request.method === "GET" && path === "/api/admin/guestbook") {
    const { results } = await env.DB.prepare("SELECT id,name,country,message,status,created_at FROM guestbook_messages ORDER BY CASE status WHEN 'pending' THEN 0 ELSE 1 END, created_at DESC LIMIT 300").all();
    return json({ messages: results || [] });
  }
  const guestbookRoute = path.match(/^\/api\/admin\/guestbook\/(\d+)$/);
  if (guestbookRoute && request.method === "POST") {
    let body; try { body = await request.json(); } catch { return json({error:"Ongeldige aanvraag."},400); }
    if (body.action !== "approve") return json({error:"Ongeldige actie."},400);
    const result = await env.DB.prepare("UPDATE guestbook_messages SET status='approved' WHERE id=?").bind(Number(guestbookRoute[1])).run();
    if (!result.meta.changes) return json({error:"Bericht niet gevonden."},404);
    return json({ok:true});
  }
  if (guestbookRoute && request.method === "DELETE") {
    const result = await env.DB.prepare("DELETE FROM guestbook_messages WHERE id=?").bind(Number(guestbookRoute[1])).run();
    if (!result.meta.changes) return json({error:"Bericht niet gevonden."},404);
    return json({ok:true});
  }

  if (request.method === "GET" && path === "/api/admin/analytics") {
    const period = url.searchParams.get("period") || "30";
    const days = period === "all" ? 36500 : Math.min(3650, Math.max(1, Number(period) || 30));
    const since = new Date(Date.now() - days * 86400000).toISOString().slice(0,19).replace("T"," ");
    const filter = period === "all" ? "" : " WHERE created_at >= ?";
    const bind = period === "all" ? [] : [since];
    const total = await env.DB.prepare("SELECT COUNT(*) AS n FROM analytics_events" + filter).bind(...bind).first();
    const visitors = await env.DB.prepare("SELECT COUNT(DISTINCT visitor_hash) AS n FROM analytics_events" + filter).bind(...bind).first();
    const pages = await env.DB.prepare("SELECT COUNT(*) AS n FROM analytics_events WHERE event_type='pageview'" + (period === "all" ? "" : " AND created_at>=?")).bind(...bind).first();
    const clicks = await env.DB.prepare("SELECT COUNT(*) AS n FROM analytics_events WHERE event_type='click'" + (period === "all" ? "" : " AND created_at>=?")).bind(...bind).first();
    const top = await env.DB.prepare("SELECT target,COUNT(*) AS clicks FROM analytics_events WHERE event_type='click'" + (period === "all" ? "" : " AND created_at>=?") + " GROUP BY target ORDER BY clicks DESC LIMIT 15").bind(...bind).all();
    const daily = await env.DB.prepare("SELECT substr(created_at,1,10) AS day,SUM(event_type='pageview') AS pageviews,SUM(event_type='click') AS clicks,COUNT(DISTINCT visitor_hash) AS visitors FROM analytics_events" + (period === "all" ? "" : " WHERE created_at>=?") + " GROUP BY day ORDER BY day DESC LIMIT 60").bind(...bind).all();
    return json({visitors:visitors?.n||0,pageviews:pages?.n||0,clicks:clicks?.n||0,events:total?.n||0,top:top.results||[],daily:daily.results||[]});
  }
  if (request.method === "GET" && path === "/api/admin/analytics.csv") {
    const csvPeriod = url.searchParams.get("period") || "30";
    const csvDays = csvPeriod === "all" ? 36500 : Math.min(3650, Math.max(1, Number(csvPeriod) || 30));
    const csvSince = new Date(Date.now() - csvDays * 86400000).toISOString().slice(0,19).replace("T"," ");
    const rows = csvPeriod === "all"
      ? await env.DB.prepare("SELECT created_at,event_type,page,target,visitor_hash FROM analytics_events ORDER BY created_at DESC LIMIT 50000").all()
      : await env.DB.prepare("SELECT created_at,event_type,page,target,visitor_hash FROM analytics_events WHERE created_at>=? ORDER BY created_at DESC LIMIT 50000").bind(csvSince).all();
    const escCsv = v => '"' + String(v ?? '').replace(/"/g,'""') + '"';
    const csv = ["sep=;","Datum en tijd;Gebeurtenis;Pagina;Link;Anonieme bezoeker",...(rows.results||[]).map(r=>[r.created_at,r.event_type,r.page,r.target,r.visitor_hash].map(escCsv).join(";"))].join("\r\n");
    return new Response("\ufeff"+csv,{headers:{"content-type":"text/csv; charset=utf-8","content-disposition":"attachment; filename=website-statistieken.csv","cache-control":"no-store"}});
  }

  if (request.method === "GET" && path === "/api/admin/events") {
    const { results } = await env.DB.prepare("SELECT * FROM tournaments ORDER BY event_date,event_time").all();
    return json({ events: (results || []).map(event => ({ ...event, flyer_url: flyerUrl(event.flyer_key) })) });
  }
  if (request.method === "GET" && path === "/api/admin/brackets") {
    if (!(await requireAdmin(request, env))) return json({error:"Niet ingelogd."},401);
    const tournamentId = Number(url.searchParams.get("tournament_id"));
    const bracket = url.searchParams.get("bracket");
    if (!Number.isInteger(tournamentId) || tournamentId < 1 || !["winners","losers"].includes(bracket)) return json({error:"Kies een toernooi en bracket."},400);
    const { results } = await env.DB.prepare("SELECT id,round_order,round_name,match_order,player1_name,player2_name,player1_score,player2_score FROM tournament_bracket_matches WHERE tournament_id=? AND bracket_type=? ORDER BY round_order,match_order").bind(tournamentId,bracket).all();
    return json({matches:results||[]});
  }
  if (request.method === "POST" && path === "/api/admin/brackets") {
    if (!(await requireAdmin(request, env))) return json({error:"Niet ingelogd."},401);
    let b; try { b = await request.json(); } catch { return json({error:"Ongeldige aanvraag."},400); }
    const tournamentId=Number(b.tournament_id), bracket=b.bracket;
    if (!Number.isInteger(tournamentId)||tournamentId<1||!["winners","losers"].includes(bracket)) return json({error:"Kies een toernooi en bracket."},400);
    const tournament=await env.DB.prepare("SELECT id FROM tournaments WHERE id=?").bind(tournamentId).first();
    if(!tournament)return json({error:"Toernooi niet gevonden."},404);
    if(!Array.isArray(b.players))return json({error:"Vul de spelers als lijst in."},400);
    const players=b.players.map(x=>String(x||"").trim()).filter(Boolean);
    if(players.length<2||players.length>32||(players.length&(players.length-1))!==0||players.some(x=>x.length>100))return json({error:"Gebruik 2, 4, 8, 16 of 32 spelers. Eén naam per regel."},400);
    const firstRound=players.length===32?1:players.length===16?2:players.length===8?3:players.length===4?4:5;
    const roundName={1:"Last 32",2:"Last 16",3:"Quarter-Final",4:"Semi-Final",5:"Final"}[firstRound];
    const stmts=[env.DB.prepare("DELETE FROM tournament_bracket_matches WHERE tournament_id=? AND bracket_type=?").bind(tournamentId,bracket)];
    for(let i=0;i<players.length;i+=2){
      if(players[i].toUpperCase()==="BYE" && players[i+1].toUpperCase()==="BYE")return json({error:"Een wedstrijd kan niet uit twee BYE-plaatsen bestaan."},400);
      const p1=players[i],p2=players[i+1];
      const s1=p2.toUpperCase()==="BYE"?1:(p1.toUpperCase()==="BYE"?0:null);
      const s2=p1.toUpperCase()==="BYE"?1:(p2.toUpperCase()==="BYE"?0:null);
      stmts.push(env.DB.prepare("INSERT INTO tournament_bracket_matches (tournament_id,bracket_type,round_order,round_name,match_order,player1_name,player2_name,player1_score,player2_score) VALUES (?,?,?,?,?,?,?,?,?)").bind(tournamentId,bracket,firstRound,roundName,i/2+1,p1,p2,s1,s2));
    }
    await env.DB.batch(stmts);
    await advanceBracketRounds(env.DB,tournamentId,bracket,firstRound);
    return json({ok:true,count:players.length,round:roundName});
  }
  if (request.method === "PUT" && path === "/api/admin/brackets/match") {
    if (!(await requireAdmin(request, env))) return json({error:"Niet ingelogd."},401);
    let b; try { b=await request.json(); } catch { return json({error:"Ongeldige aanvraag."},400); }
    const id=Number(b.id),s1=Number(b.player1_score),s2=Number(b.player2_score);
    if(!Number.isInteger(id)||id<1||!Number.isInteger(s1)||!Number.isInteger(s2)||s1<0||s2<0||s1===s2)return json({error:"Vul twee verschillende eindstanden in (gelijkspel is niet mogelijk)."},400);
    const match=await env.DB.prepare("SELECT * FROM tournament_bracket_matches WHERE id=?").bind(id).first();
    if(!match)return json({error:"Wedstrijd niet gevonden."},404);
    const later=await env.DB.prepare("DELETE FROM tournament_bracket_matches WHERE tournament_id=? AND bracket_type=? AND round_order>? ").bind(match.tournament_id,match.bracket_type,match.round_order).run();
    await env.DB.prepare("UPDATE tournament_bracket_matches SET player1_score=?,player2_score=? WHERE id=?").bind(s1,s2,id).run();
    await advanceBracketRounds(env.DB,match.tournament_id,match.bracket_type,match.round_order);
    return json({ok:true});
  }
  if (request.method === "DELETE" && path === "/api/admin/brackets") {
    if (!(await requireAdmin(request, env))) return json({error:"Niet ingelogd."},401);
    const tournamentId=Number(url.searchParams.get("tournament_id")),bracket=url.searchParams.get("bracket");
    if(!Number.isInteger(tournamentId)||tournamentId<1||!["winners","losers"].includes(bracket))return json({error:"Kies een toernooi en bracket."},400);
    await env.DB.prepare("DELETE FROM tournament_bracket_matches WHERE tournament_id=? AND bracket_type=?").bind(tournamentId,bracket).run();
    return json({ok:true});
  }

  if (request.method === "GET" && path === "/api/admin/results") {
    const tournamentId = Number(url.searchParams.get("tournament_id"));
    if (!Number.isInteger(tournamentId) || tournamentId < 1) return json({error:"Kies een toernooi."},400);
    const { results } = await env.DB.prepare("SELECT player_name FROM tournament_results WHERE tournament_id=? ORDER BY position").bind(tournamentId).all();
    return json({ entries: (results || []).map(x => x.player_name) });
  }
  if (request.method === "DELETE" && path === "/api/admin/results") {
    const tournamentId = Number(url.searchParams.get("tournament_id"));
    if (!Number.isInteger(tournamentId) || tournamentId < 1) return json({error:"Kies een toernooi."},400);
    const tournament = await env.DB.prepare("SELECT id FROM tournaments WHERE id=?").bind(tournamentId).first();
    if (!tournament) return json({error:"Toernooi niet gevonden."},404);
    await env.DB.prepare("DELETE FROM tournament_results WHERE tournament_id=?").bind(tournamentId).run();
    return json({ok:true});
  }
  if (request.method === "POST" && path === "/api/admin/results") {
    let b; try { b = await request.json(); } catch { return json({error:"Ongeldige aanvraag."},400); }
    const tournamentId = Number(b.tournament_id);
    if (!Number.isInteger(tournamentId) || tournamentId < 1) return json({error:"Kies een toernooi."},400);
    const tournament = await env.DB.prepare("SELECT id FROM tournaments WHERE id=?").bind(tournamentId).first();
    if (!tournament) return json({error:"Toernooi niet gevonden."},404);
    if (!Array.isArray(b.entries)) return json({error:"Voer de spelers als lijst in."},400);
    const entries = b.entries.map(x => String(x || "").trim()).filter(Boolean);
    if (entries.length > 512 || entries.some(x => x.length > 100)) return json({error:"Maximaal 512 spelers; namen maximaal 100 tekens."},400);
    const statements = [env.DB.prepare("DELETE FROM tournament_results WHERE tournament_id=?").bind(tournamentId)];
    entries.forEach((name, i) => statements.push(env.DB.prepare("INSERT INTO tournament_results (tournament_id,player_name,position) VALUES (?,?,?)").bind(tournamentId,name,i+1)));
    await env.DB.batch(statements);
    return json({ok:true,count:entries.length});
  }
  if (request.method === "POST" && path === "/api/admin/events") {
    let b; try { b = await request.json(); } catch { return json({error:"Ongeldige aanvraag."},400); }
    const fields = [b.name,b.venue,b.event_date,b.event_time,b.registrations,b.entry_fee,b.format,b.registration_url,b.status || "published"];
    if (!String(b.name || "").trim() || !/^\d{4}-\d{2}-\d{2}$/.test(b.event_date || "")) return json({error:"Vul minimaal een naam en geldige datum in."},400);
    if (b.registration_url && !/^https?:\/\//i.test(b.registration_url)) return json({error:"De inschrijflink moet met http:// of https:// beginnen."},400);
    const r = await env.DB.prepare("INSERT INTO tournaments (name,venue,event_date,event_time,registrations,entry_fee,format,registration_url,status) VALUES (?,?,?,?,?,?,?,?,?)").bind(...fields.map(v=>String(v ?? ""))).run();
    return json({ok:true,id:r.meta.last_row_id});
  }

  if (request.method === "GET" && path === "/api/admin/gallery") {
    const tournamentId = Number(url.searchParams.get("tournament_id"));
    if (!Number.isInteger(tournamentId) || tournamentId < 1) return json({error:"Kies een toernooi."},400);
    const { results } = await env.DB.prepare("SELECT id,media_type,media_format,caption,media_key FROM tournament_gallery WHERE tournament_id=? ORDER BY CASE media_type WHEN 'winner' THEN 0 ELSE 1 END,id DESC").bind(tournamentId).all();
    return json({ photos: (results || []).map(x => ({...x,url:flyerUrl(x.media_key)})) });
  }
  const galleryRoute = path.match(/^\/api\/admin\/events\/(\d+)\/gallery$/);
  if (galleryRoute && request.method === "POST") {
    if (!env.BUCKET) return json({error:"De R2-binding BUCKET ontbreekt in Cloudflare."},503);
    const tournamentId = Number(galleryRoute[1]);
    const event = await env.DB.prepare("SELECT id FROM tournaments WHERE id=?").bind(tournamentId).first();
    if (!event) return json({error:"Toernooi niet gevonden."},404);
    const form = await request.formData();
    const file = form.get("photo");
    const requestedFormat = form.get("media_format") === "video" ? "video" : "image";
    const mediaType = form.get("media_type") === "winner" ? "winner" : "photo";
    const caption = String(form.get("caption") || "").trim().slice(0,120);
    if (!file || typeof file.arrayBuffer !== "function") return json({error:"Kies eerst een bestand."},400);
    if (requestedFormat === "video") {
      if (!ALLOWED_VIDEO_TYPES.has(file.type)) return json({error:"Gebruik een MP4- of WebM-video."},415);
      if (file.size > MAX_VIDEO_BYTES) return json({error:"De video is groter dan 50 MB."},413);
    } else {
      if (!ALLOWED_FLYER_TYPES.has(file.type)) return json({error:"Gebruik een JPG-, PNG- of WebP-afbeelding."},415);
      if (file.size > MAX_GALLERY_BYTES) return json({error:"De foto is groter dan 8 MB."},413);
    }
    const ext = requestedFormat === "video" ? (file.type === "video/webm" ? "webm" : "mp4") : (file.type === "image/jpeg" ? "jpg" : file.type === "image/png" ? "png" : "webp");
    const key = `gallery/${tournamentId}/${randomToken()}.${ext}`;
    await env.BUCKET.put(key, await file.arrayBuffer(), { httpMetadata: { contentType: file.type } });
    if (mediaType === "winner") {
      const old = await env.DB.prepare("SELECT id,media_key FROM tournament_gallery WHERE tournament_id=? AND media_type='winner'").bind(tournamentId).all();
      for (const item of old.results || []) { await env.DB.prepare("DELETE FROM tournament_gallery WHERE id=?").bind(item.id).run(); await env.BUCKET.delete(item.media_key); }
    }
    const result = await env.DB.prepare("INSERT INTO tournament_gallery (tournament_id,media_key,media_type,caption,media_format) VALUES (?,?,?,?,?)").bind(tournamentId,key,mediaType,caption,requestedFormat).run();
    return json({ok:true,id:result.meta.last_row_id,url:flyerUrl(key)});
  }
  const galleryItemRoute = path.match(/^\/api\/admin\/gallery\/(\d+)$/);
  if (galleryItemRoute && request.method === "DELETE") {
    const id = Number(galleryItemRoute[1]);
    const item = await env.DB.prepare("SELECT media_key FROM tournament_gallery WHERE id=?").bind(id).first();
    if (!item) return json({error:"Foto niet gevonden."},404);
    if (env.BUCKET) await env.BUCKET.delete(item.media_key);
    await env.DB.prepare("DELETE FROM tournament_gallery WHERE id=?").bind(id).run();
    return json({ok:true});
  }

  const flyerRoute = path.match(/^\/api\/admin\/events\/(\d+)\/flyer$/);
  if (flyerRoute && request.method === "POST") {
    if (!env.BUCKET) return json({error:"De R2-binding BUCKET ontbreekt in Cloudflare."},503);
    const id = Number(flyerRoute[1]);
    const event = await env.DB.prepare("SELECT id,flyer_key FROM tournaments WHERE id=?").bind(id).first();
    if (!event) return json({error:"Toernooi niet gevonden."},404);
    const form = await request.formData();
    const file = form.get("flyer");
    if (!file || typeof file.arrayBuffer !== "function") return json({error:"Kies eerst een flyer."},400);
    if (!ALLOWED_FLYER_TYPES.has(file.type)) return json({error:"Gebruik een JPG-, PNG- of WebP-afbeelding."},415);
    if (file.size > MAX_FLYER_BYTES) return json({error:"De flyer is groter dan 8 MB."},413);
    const ext = file.type === "image/jpeg" ? "jpg" : file.type === "image/png" ? "png" : "webp";
    const key = `flyers/${id}/${randomToken()}.${ext}`;
    await env.BUCKET.put(key, await file.arrayBuffer(), { httpMetadata: { contentType: file.type } });
    await env.DB.prepare("UPDATE tournaments SET flyer_key=? WHERE id=?").bind(key,id).run();
    if (event.flyer_key) await env.BUCKET.delete(event.flyer_key);
    return json({ok:true,flyer_url:flyerUrl(key)});
  }
  if (flyerRoute && request.method === "DELETE") {
    const id = Number(flyerRoute[1]);
    const event = await env.DB.prepare("SELECT flyer_key FROM tournaments WHERE id=?").bind(id).first();
    if (!event) return json({error:"Toernooi niet gevonden."},404);
    if (event.flyer_key && env.BUCKET) await env.BUCKET.delete(event.flyer_key);
    await env.DB.prepare("UPDATE tournaments SET flyer_key=NULL WHERE id=?").bind(id).run();
    return json({ok:true});
  }

  const edit = path.match(/^\/api\/admin\/events\/(\d+)$/);
  if (edit && request.method === "PUT") {
    let b; try { b = await request.json(); } catch { return json({error:"Ongeldige aanvraag."},400); }
    if (!String(b.name || "").trim() || !/^\d{4}-\d{2}-\d{2}$/.test(b.event_date || "")) return json({error:"Vul minimaal een naam en geldige datum in."},400);
    if (b.registration_url && !/^https?:\/\//i.test(b.registration_url)) return json({error:"De inschrijflink moet met http:// of https:// beginnen."},400);
    await env.DB.prepare("UPDATE tournaments SET name=?,venue=?,event_date=?,event_time=?,registrations=?,entry_fee=?,format=?,registration_url=?,status=? WHERE id=?").bind(String(b.name),String(b.venue||""),String(b.event_date),String(b.event_time||""),String(b.registrations||""),String(b.entry_fee||""),String(b.format||"Singles"),String(b.registration_url||""),String(b.status||"published"),Number(edit[1])).run();
    return json({ok:true});
  }
  if (edit && request.method === "DELETE") {
    const id = Number(edit[1]);
    const event = await env.DB.prepare("SELECT flyer_key FROM tournaments WHERE id=?").bind(id).first();
    if (event?.flyer_key && env.BUCKET) await env.BUCKET.delete(event.flyer_key);
    await env.DB.prepare("DELETE FROM tournaments WHERE id=?").bind(id).run();
    return json({ok:true});
  }
  return json({error:"Niet gevonden."},404);
}
export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname.startsWith("/api/") || url.pathname.startsWith("/media/")) {
      try { return await api(request, env); }
      catch (e) { return json({error:"Serverfout. Controleer de D1-tabellen, R2-binding en databasekolom flyer_key."},500); }
    }
    return env.ASSETS.fetch(request);
  }
};
