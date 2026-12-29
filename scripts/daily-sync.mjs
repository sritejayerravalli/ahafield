import crypto from "node:crypto";

const {
  SUPABASE_URL,
  SUPABASE_SERVICE_ROLE_KEY
} = process.env;

if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) {
  throw new Error("Supabase secrets are missing");
}

const base = `${SUPABASE_URL.replace(/\/$/, "")}/rest/v1/`;

const headers = {
  apikey: SUPABASE_SERVICE_ROLE_KEY,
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

function readableText(html) {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, " ")
    .replace(/<svg[\s\S]*?<\/svg>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;|&#160;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 50000);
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

    const raw = await response.text();
    const content = readableText(raw);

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

    const changeEvent = await database("change_events", {
      method: "POST",
      headers: {
        Prefer: "return=representation"
      },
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

    if (source.source_type === "official_news") {
      await database("content_drafts", {
        method: "POST",
        body: JSON.stringify({
          change_event_id: changeEvent[0].id,
          title: `Update detected: ${source.name}`,
          draft_text: `A change was detected in the official news source.

Review the original source before publishing:
${source.url}

Readable source content:
${content.slice(0, 5000)}`,
          model_name: "manual-review",
          verification_status: "pending"
        })
      });

      console.log(`News review record created: ${source.name}`);
    } else {
      console.log(
        `Documentation change stored for feature review: ${source.name}`
      );
    }
  } catch (error) {
    console.error(`Failed: ${source.name}`, error.message);
  }
}
