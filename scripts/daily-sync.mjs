import crypto from "node:crypto";

const {
  SUPABASE_URL,
  SUPABASE_SERVICE_ROLE_KEY,
  GROQ_API_KEY
} = process.env;

const GROQ_MODEL = "llama-3.3-70b-versatile";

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

async function createGroqDraft(source, content, changeEventId) {
  if (!GROQ_API_KEY) {
    console.log("Groq key is missing; draft was not created.");
    return;
  }

  const response = await fetch(
    "https://api.groq.com/openai/v1/chat/completions",
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${GROQ_API_KEY}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        model: GROQ_MODEL,
        temperature: 0.1,
        response_format: {
          type: "json_object"
        },
        messages: [
          {
            role: "system",
            content:
              "Use only the supplied official source. Do not invent facts. Return JSON with exactly two fields: title and draft_text."
          },
          {
            role: "user",
            content: `Official source name: ${source.name}
Official URL: ${source.url}

Source content:
${content.slice(0, 12000)}`
          }
        ]
      })
    }
  );

  if (!response.ok) {
    const message = await response.text();
    throw new Error(`Groq error ${response.status}: ${message}`);
  }

  const result = await response.json();
  const text = result.choices?.[0]?.message?.content;

  if (!text) {
    throw new Error("Groq returned no draft");
  }

  const draft = JSON.parse(text);

  await database("content_drafts", {
    method: "POST",
    body: JSON.stringify({
      change_event_id: changeEventId,
      title: draft.title,
      draft_text: draft.draft_text,
      model_name: GROQ_MODEL,
      verification_status: "pending"
    })
  });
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

    await createGroqDraft(
      source,
      content,
      changeEvent[0].id
    );

    console.log(`Processed: ${source.name}`);
  } catch (error) {
    console.error(`Failed: ${source.name}`, error.message);
  }
}
