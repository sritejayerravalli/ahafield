import crypto from "node:crypto";

const url = process.env.SUPABASE_URL;
const key = process.env.SUPABASE_SERVICE_ROLE_KEY;

if (!url || !key) {
  throw new Error("Supabase secrets are missing");
}

const base = `${url.replace(/\/$/, "")}/rest/v1/`;

const headers = {
  apikey: key,
  "Content-Type": "application/json"
};

async function database(path, options = {}) {
  const response = await fetch(base + path, {
    ...options,
    headers: {
      ...headers,
      ...(options.headers || {})
    }
  });

  if (!response.ok) {
    const message = await response.text();
    throw new Error(`Supabase error ${response.status}: ${message}`);
  }

  return response.status === 204 ? null : response.json();
}

const sources = await database(
  "sources?active=eq.true&select=*&order=id.asc"
);

for (const source of sources) {
  try {
    const response = await fetch(source.url, {
      headers: {
        "User-Agent": "AhaField-source-monitor/1.0"
      }
    });

    if (!response.ok) {
      throw new Error(`Source returned ${response.status}`);
    }

    const content = (await response.text()).slice(0, 200000);

    const hash = crypto
      .createHash("sha256")
      .update(content)
      .digest("hex");

    const previous = await database(
      `source_snapshots?source_id=eq.${source.id}&select=id,content_hash&order=fetched_at.desc&limit=1`
    );

    if (previous[0]?.content_hash === hash) {
      console.log(`Unchanged: ${source.name}`);
      continue;
    }

    const snapshot = await database("source_snapshots", {
      method: "POST",
      headers: {
        Prefer: "return=representation"
      },
      body: JSON.stringify({
        source_id: source.id,
        content_hash: hash,
        content_text: content,
        source_url: source.url
      })
    });

    await database("change_events", {
      method: "POST",
      body: JSON.stringify({
        source_id: source.id,
        change_type: previous[0]
          ? "content_changed"
          : "first_snapshot",
        summary: `New content detected from ${source.name}`,
        old_snapshot_id: previous[0]?.id || null,
        new_snapshot_id: snapshot[0].id,
        status: "detected"
      })
    });

    await database(`sources?id=eq.${source.id}`, {
      method: "PATCH",
      body: JSON.stringify({
        last_checked_at: new Date().toISOString(),
        last_content_hash: hash
      })
    });

    console.log(`Changed: ${source.name}`);
  } catch (error) {
    console.error(`Failed: ${source.name}`, error.message);
  }
}
