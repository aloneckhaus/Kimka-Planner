require("dotenv").config();
const express = require("express");
const twilio = require("twilio");
const Anthropic = require("@anthropic-ai/sdk");
const admin = require("firebase-admin");

// ─── Validate required env vars ───────────────────────────────────────────────
const REQUIRED_ENV = [
  "ANTHROPIC_API_KEY",
  "TWILIO_ACCOUNT_SID",
  "TWILIO_AUTH_TOKEN",
  "TWILIO_WHATSAPP_NUMBER",
  "FIREBASE_SERVICE_ACCOUNT",
];
for (const key of REQUIRED_ENV) {
  if (!process.env[key]) {
    console.error(`Missing required environment variable: ${key}`);
    process.exit(1);
  }
}

// ─── Firebase ─────────────────────────────────────────────────────────────────
let serviceAccount;
try {
  serviceAccount = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT);
} catch {
  console.error(
    "FIREBASE_SERVICE_ACCOUNT must be valid JSON. Got:",
    process.env.FIREBASE_SERVICE_ACCOUNT?.slice(0, 40)
  );
  process.exit(1);
}
admin.initializeApp({ credential: admin.credential.cert(serviceAccount) });
const db = admin.firestore();

// ─── Clients ──────────────────────────────────────────────────────────────────
const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
const twilioClient = twilio(
  process.env.TWILIO_ACCOUNT_SID,
  process.env.TWILIO_AUTH_TOKEN
);

const HOUSEHOLD_ID = process.env.HOUSEHOLD_ID || "alon-kim";
const PORT = parseInt(process.env.PORT || "3000", 10);

// ─── Constants ────────────────────────────────────────────────────────────────
const DAYS = ["ראשון", "שני", "שלישי", "רביעי", "חמישי", "שישי", "שבת"];
const SLOTS = [
  "בוקר (07:00)",
  "צהריים (10:00)",
  'אחה"צ (16:00)',
  "ערב (20:00)",
];

// ─── Firebase helpers ─────────────────────────────────────────────────────────
async function getPlanData() {
  const snap = await db.collection("plans").doc(HOUSEHOLD_ID).get();
  if (!snap.exists)
    return { events: [], dropoff: Array(7).fill(null), pickup: Array(7).fill(null) };
  const data = snap.data();
  return {
    events: data.events || [],
    dropoff: data.dropoff || Array(7).fill(null),
    pickup: data.pickup || Array(7).fill(null),
  };
}

async function savePlanData(data) {
  await db
    .collection("plans")
    .doc(HOUSEHOLD_ID)
    .set(
      { ...data, updatedAt: admin.firestore.FieldValue.serverTimestamp() },
      { merge: true }
    );
}

function genId() {
  return Math.random().toString(36).slice(2, 9);
}

// ─── Claude Tools ─────────────────────────────────────────────────────────────
const TOOLS = [
  {
    name: "get_schedule",
    description:
      "קבל את לוח הזמנים השבועי המלא כולל כל האירועים ותורנויות הגן. השתמש בכלי זה כאשר המשתמש רוצה לראות את הלוח.",
    input_schema: { type: "object", properties: {}, required: [] },
  },
  {
    name: "add_event",
    description: "הוסף אירוע חדש ללוח הזמנים השבועי.",
    input_schema: {
      type: "object",
      properties: {
        title: { type: "string", description: "כותרת האירוע" },
        day: {
          type: "integer",
          description:
            "מספר היום: 0=ראשון, 1=שני, 2=שלישי, 3=רביעי, 4=חמישי, 5=שישי, 6=שבת",
          minimum: 0,
          maximum: 6,
        },
        slot: {
          type: "integer",
          description:
            "משבצת זמן: 0=בוקר(07:00), 1=צהריים(10:00), 2=אחה\"צ(16:00), 3=ערב(20:00)",
          minimum: 0,
          maximum: 3,
        },
        person: {
          type: "string",
          description: "מי אחראי לאירוע",
          enum: ["אלון", "קים", "משפחה", "אחר"],
        },
        notes: {
          type: "string",
          description: "הערות נוספות (אופציונלי)",
        },
      },
      required: ["title", "day", "slot", "person"],
    },
  },
  {
    name: "update_event",
    description:
      "עדכן אירוע קיים. השתמש ב-get_schedule כדי לקבל את מזהי האירועים.",
    input_schema: {
      type: "object",
      properties: {
        event_id: { type: "string", description: "מזהה האירוע לעדכון" },
        title: { type: "string", description: "כותרת חדשה (אופציונלי)" },
        day: {
          type: "integer",
          description: "יום חדש 0-6 (אופציונלי)",
          minimum: 0,
          maximum: 6,
        },
        slot: {
          type: "integer",
          description: "משבצת זמן חדשה 0-3 (אופציונלי)",
          minimum: 0,
          maximum: 3,
        },
        person: {
          type: "string",
          description: "אדם אחראי חדש (אופציונלי)",
          enum: ["אלון", "קים", "משפחה", "אחר"],
        },
        notes: { type: "string", description: "הערות חדשות (אופציונלי)" },
      },
      required: ["event_id"],
    },
  },
  {
    name: "delete_event",
    description:
      "מחק אירוע מהלוח לפי מזהה. השתמש ב-get_schedule כדי לקבל את המזהה.",
    input_schema: {
      type: "object",
      properties: {
        event_id: { type: "string", description: "מזהה האירוע למחיקה" },
      },
      required: ["event_id"],
    },
  },
  {
    name: "set_duty",
    description:
      "הגדר תורנות הורדה או איסוף מהגן ליום ספציפי. רלוונטי רק לימים ראשון עד חמישי.",
    input_schema: {
      type: "object",
      properties: {
        day: {
          type: "integer",
          description: "מספר היום: 0=ראשון עד 4=חמישי",
          minimum: 0,
          maximum: 4,
        },
        duty_type: {
          type: "string",
          description: "סוג תורנות: dropoff=הורדה לגן, pickup=איסוף מהגן",
          enum: ["dropoff", "pickup"],
        },
        person: {
          type: "string",
          description: "מי מבצע את התורנות",
          enum: ["אלון", "קים", "סבתא"],
        },
      },
      required: ["day", "duty_type", "person"],
    },
  },
  {
    name: "clear_duty",
    description: "בטל תורנות הורדה או איסוף מהגן ליום ספציפי.",
    input_schema: {
      type: "object",
      properties: {
        day: {
          type: "integer",
          description: "מספר היום: 0=ראשון עד 4=חמישי",
          minimum: 0,
          maximum: 4,
        },
        duty_type: {
          type: "string",
          description: "סוג תורנות: dropoff=הורדה לגן, pickup=איסוף מהגן",
          enum: ["dropoff", "pickup"],
        },
      },
      required: ["day", "duty_type"],
    },
  },
];

// ─── Tool execution ───────────────────────────────────────────────────────────
async function executeTool(name, input) {
  const data = await getPlanData();

  switch (name) {
    case "get_schedule": {
      const events = data.events;
      if (!events.length) {
        return "אין אירועים השבוע.\n\nהורדות לגן: לא הוגדרו\nאיסופים מהגן: לא הוגדרו";
      }

      // Group by day
      const byDay = Array.from({ length: 7 }, () => []);
      events.forEach((e) => {
        if (e.day >= 0 && e.day < 7) byDay[e.day].push(e);
      });

      const lines = ["📅 *לוח הזמנים השבועי*\n"];
      for (let d = 0; d < 7; d++) {
        const dayEvents = byDay[d];
        if (dayEvents.length === 0) continue;
        lines.push(`*${DAYS[d]}:*`);
        dayEvents
          .sort((a, b) => a.slot - b.slot)
          .forEach((e) => {
            const slotLabel = SLOTS[e.slot] || `slot ${e.slot}`;
            lines.push(
              `  • ${slotLabel} – ${e.title} [${e.person}]${
                e.notes ? ` _(${e.notes})_` : ""
              } \`id:${e.id}\``
            );
          });
      }

      const dropoff = (data.dropoff || [])
        .map((p, i) => (p ? `${DAYS[i]}:${p}` : null))
        .filter(Boolean)
        .join(", ");
      const pickup = (data.pickup || [])
        .map((p, i) => (p ? `${DAYS[i]}:${p}` : null))
        .filter(Boolean)
        .join(", ");

      lines.push(`\n🏫 *הורדות לגן:* ${dropoff || "לא הוגדרו"}`);
      lines.push(`🏫 *איסופים מהגן:* ${pickup || "לא הוגדרו"}`);
      return lines.join("\n");
    }

    case "add_event": {
      const newEvent = {
        id: genId(),
        day: input.day,
        slot: input.slot,
        title: input.title,
        person: input.person,
        notes: input.notes || "",
      };
      const events = [...data.events, newEvent];
      await savePlanData({ ...data, events });
      return `✅ נוסף: "${newEvent.title}" ב${DAYS[newEvent.day]} ${SLOTS[newEvent.slot]} (${newEvent.person}) | מזהה: ${newEvent.id}`;
    }

    case "update_event": {
      const events = [...data.events];
      const idx = events.findIndex((e) => e.id === input.event_id);
      if (idx < 0) return `❌ לא נמצא אירוע עם מזהה ${input.event_id}`;
      const updated = { ...events[idx] };
      if (input.title !== undefined) updated.title = input.title;
      if (input.day !== undefined) updated.day = input.day;
      if (input.slot !== undefined) updated.slot = input.slot;
      if (input.person !== undefined) updated.person = input.person;
      if (input.notes !== undefined) updated.notes = input.notes;
      events[idx] = updated;
      await savePlanData({ ...data, events });
      return `✅ האירוע "${updated.title}" עודכן`;
    }

    case "delete_event": {
      const before = data.events.length;
      const events = data.events.filter((e) => e.id !== input.event_id);
      if (events.length === before)
        return `❌ לא נמצא אירוע עם מזהה ${input.event_id}`;
      await savePlanData({ ...data, events });
      return `✅ האירוע נמחק`;
    }

    case "set_duty": {
      const field = input.duty_type;
      const arr = [...(data[field] || Array(7).fill(null))];
      arr[input.day] = input.person;
      await savePlanData({ ...data, [field]: arr });
      const label = field === "dropoff" ? "הורדה לגן" : "איסוף מהגן";
      return `✅ ${label} ב${DAYS[input.day]} הוגדר ל${input.person}`;
    }

    case "clear_duty": {
      const field = input.duty_type;
      const arr = [...(data[field] || Array(7).fill(null))];
      arr[input.day] = null;
      await savePlanData({ ...data, [field]: arr });
      const label = field === "dropoff" ? "הורדה לגן" : "איסוף מהגן";
      return `✅ ${label} ב${DAYS[input.day]} בוטל`;
    }

    default:
      return `❌ כלי לא מוכר: ${name}`;
  }
}

// ─── System prompt ────────────────────────────────────────────────────────────
const SYSTEM_PROMPT = `אתה עוזר חכם ומחובב עבור הלוח השבועי המשפחתי של אלון וקים.

*המערכת:*
- לוח שבועי עם 7 ימים (0=ראשון ... 6=שבת)
- 4 משבצות זמן ביום: 0=בוקר(07:00), 1=צהריים(10:00), 2=אחה"צ(16:00), 3=ערב(20:00)
- אנשים: אלון, קים, משפחה, אחר
- תורנויות גן (ימים 0-4 בלבד): הורדה (dropoff) ואיסוף (pickup)

*הנחיות:*
- תמיד תענה בעברית, בשפה חמה וקצרה
- כשמבקשים לראות את הלוח – קרא תמיד ל-get_schedule
- כשמבקשים להוסיף/לשנות/למחוק – בצע ואשר בקצרה
- לפני מחיקה, ודא מזהה עם get_schedule
- אל תחזיר מזהים טכניים בתשובות אלא אם נשאלת ספציפית
- שמור תשובות קצרות – WhatsApp עם עד 1000 תווים לעדיפות`;

// ─── Conversation memory (per phone number) ───────────────────────────────────
// history: Map<phone, { role, content }[]>
const conversations = new Map();
const MAX_HISTORY = 20; // keep last N messages per user

// ─── Agentic loop ─────────────────────────────────────────────────────────────
async function runAgent(phone, userText) {
  if (!conversations.has(phone)) conversations.set(phone, []);
  const history = conversations.get(phone);

  history.push({ role: "user", content: userText });
  if (history.length > MAX_HISTORY) history.splice(0, history.length - MAX_HISTORY);

  // We build a working copy so we can append tool results without polluting history yet
  const messages = [...history];

  for (let turn = 0; turn < 10; turn++) {
    const response = await anthropic.messages.create({
      model: "claude-opus-4-6",
      max_tokens: 1024,
      system: SYSTEM_PROMPT,
      tools: TOOLS,
      messages,
    });

    if (response.stop_reason === "end_turn") {
      const textBlock = response.content.find((b) => b.type === "text");
      const reply = textBlock?.text || "מצטער, לא הצלחתי לעבד את הבקשה.";
      // Persist only final assistant reply to history
      history.push({ role: "assistant", content: reply });
      return reply;
    }

    if (response.stop_reason === "tool_use") {
      messages.push({ role: "assistant", content: response.content });

      const toolResults = [];
      for (const block of response.content) {
        if (block.type === "tool_use") {
          let result;
          try {
            result = await executeTool(block.name, block.input);
          } catch (err) {
            console.error(`Tool ${block.name} error:`, err);
            result = `שגיאה בביצוע הפעולה: ${err.message}`;
          }
          toolResults.push({
            type: "tool_result",
            tool_use_id: block.id,
            content: result,
          });
        }
      }
      messages.push({ role: "user", content: toolResults });
      continue;
    }

    // Unexpected stop reason
    break;
  }

  return "מצטער, נתקלתי בבעיה. נסה שוב.";
}

// ─── Express app ──────────────────────────────────────────────────────────────
const app = express();
app.use(express.urlencoded({ extended: false }));
app.use(express.json());

// Health check
app.get("/health", (_req, res) => res.json({ status: "ok" }));

// Twilio WhatsApp webhook
app.post("/webhook", async (req, res) => {
  // Optional: validate Twilio signature
  if (process.env.VALIDATE_TWILIO_SIGNATURE === "true") {
    const valid = twilio.validateRequest(
      process.env.TWILIO_AUTH_TOKEN,
      req.headers["x-twilio-signature"] || "",
      process.env.WEBHOOK_URL || `${req.protocol}://${req.get("host")}/webhook`,
      req.body
    );
    if (!valid) {
      console.warn("Invalid Twilio signature");
      return res.status(403).send("Forbidden");
    }
  }

  const from = req.body?.From; // e.g. "whatsapp:+972501234567"
  const body = req.body?.Body?.trim();

  if (!from || !body) return res.status(400).send("Bad Request");

  console.log(`[${from}] ${body}`);

  // Respond to Twilio immediately (prevent timeout), process async
  res.status(200).send("OK");

  try {
    const reply = await runAgent(from, body);
    // Split long messages (Twilio WhatsApp limit ~1600 chars)
    const chunks = splitMessage(reply, 1500);
    for (const chunk of chunks) {
      await twilioClient.messages.create({
        from: process.env.TWILIO_WHATSAPP_NUMBER,
        to: from,
        body: chunk,
      });
    }
  } catch (err) {
    console.error("Error handling message:", err);
    try {
      await twilioClient.messages.create({
        from: process.env.TWILIO_WHATSAPP_NUMBER,
        to: from,
        body: "מצטער, נתקלתי בשגיאה. נסה שוב מאוחר יותר.",
      });
    } catch {}
  }
});

function splitMessage(text, maxLen) {
  if (text.length <= maxLen) return [text];
  const parts = [];
  let remaining = text;
  while (remaining.length > maxLen) {
    // Try to break at newline
    let cut = remaining.lastIndexOf("\n", maxLen);
    if (cut < maxLen / 2) cut = maxLen;
    parts.push(remaining.slice(0, cut));
    remaining = remaining.slice(cut).trimStart();
  }
  if (remaining) parts.push(remaining);
  return parts;
}

app.listen(PORT, () => {
  console.log(`✅ Kimka WhatsApp bot listening on port ${PORT}`);
  console.log(`   Household: ${HOUSEHOLD_ID}`);
  console.log(`   Webhook:   POST /webhook`);
});
