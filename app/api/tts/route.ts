import { requireUser } from "@/lib/auth";
import { addVoiceSeconds, spokenSeconds, voiceLimitReached } from "@/lib/usage";
import { fishVoices, generateFishSpeech } from "@/lib/agent/fishSpeech";
import { generateGeminiSpeech } from "@/lib/agent/geminiSpeech";
import { NextRequest, NextResponse } from "next/server";
import { enterUser, cred } from "@/lib/credentials";

export const runtime = "nodejs";

/**
 * Neural speech, so Sarah doesn't sound like a robot.
 *
 * The browser's speechSynthesis plays the operating system's built-in voices.
 * On macOS the compact ones are robotic by design and no setting fixes that —
 * the only real fix is to stop using them. This proxies ElevenLabs instead.
 *
 * It's a server route because the API key is a secret and must never reach the
 * browser. It asks for the `with-timestamps` variant, which returns per
 * character start times alongside the audio: that's what lets the captions
 * stay in step with the speech, the job `onboundary` did for speechSynthesis.
 */

const API = "https://api.elevenlabs.io/v1";

/** Confirmed default. Override with ELEVENLABS_MODEL_ID for a faster one. */
const DEFAULT_MODEL = "eleven_flash_v2_5";

function key(): string | undefined {
  if ((process.env.IMEX_VOICE_PROVIDER || "system") === "system") return undefined;
  return process.env.ELEVENLABS_API_KEY?.trim() || undefined;
}

/**
 * ElevenLabs explains its own failures well — "Invalid API key", "missing
 * permissions", a quota message — in a JSON `detail`. Dropping that and
 * reporting a bare status code turns a two-second fix into a guessing game,
 * so the message is passed through verbatim.
 */
async function explain(res: Response): Promise<string> {
  const raw = await res.text();
  try {
    const parsed = JSON.parse(raw) as {
      detail?: { message?: string; status?: string } | string;
    };
    const d = parsed.detail;
    if (typeof d === "string") return d;
    if (d?.message) return d.status ? `${d.message} (${d.status})` : d.message;
  } catch {
    // Not JSON — fall through to the raw body.
  }
  return raw.slice(0, 300) || `HTTP ${res.status}`;
}

/**
 * Lists the voices and models on the account, so a voice can be chosen by
 * name rather than by pasting in an id found somewhere else. Also how the
 * client learns whether neural speech is configured at all.
 */
export async function GET() {
  // Signed in, so the answer describes this account's own key and voice.
  const guard = await requireUser();
  if ("response" in guard) return guard.response;
  enterUser(guard.user.id, guard.user.role === "owner");
  if (process.env.IMEX_VOICE_PROVIDER === "fish") {
    return NextResponse.json({ enabled: !!cred("FISH_AUDIO_API_KEY"), provider: "fish", configuredVoiceId: fishVoices("female").en || null });
  }
  if (process.env.IMEX_VOICE_PROVIDER === "gemini") {
    return NextResponse.json({ enabled: !!cred("GEMINI_API_KEY"), provider: "gemini", configuredVoiceId: process.env.GEMINI_TTS_VOICE || "Puck" });
  }
  const apiKey = key();
  if (!apiKey) {
    return NextResponse.json({
      enabled: false,
      reason: (process.env.IMEX_VOICE_PROVIDER || "system") === "system"
        ? "Free system speech is selected. Set IMEX_VOICE_PROVIDER=elevenlabs to opt into neural speech."
        : "ELEVENLABS_API_KEY is not set — falling back to the system voice.",
    });
  }

  try {
    const [voicesRes, modelsRes] = await Promise.all([
      fetch(`${API}/voices`, { headers: { "xi-api-key": apiKey } }),
      fetch(`${API}/models`, { headers: { "xi-api-key": apiKey } }),
    ]);

    if (!voicesRes.ok) {
      const detail = await explain(voicesRes);
      // A key scoped to text-to-speech only can be refused here and still
      // speak perfectly well, so a permissions failure is reported as a
      // warning rather than as "not configured".
      const scoped = /permission|scope|unauthorized_access/i.test(detail);
      return NextResponse.json({
        enabled: scoped,
        reason: scoped
          ? `The key can't list voices (${detail}), but may still speak. Set ELEVENLABS_VOICE_ID by hand.`
          : `ElevenLabs rejected the key (${voicesRes.status}): ${detail}`,
      });
    }

    const voices = (await voicesRes.json()) as {
      voices?: { voice_id: string; name: string; labels?: Record<string, string> }[];
    };
    const models = modelsRes.ok
      ? ((await modelsRes.json()) as { model_id: string; name?: string; can_do_text_to_speech?: boolean }[])
      : [];

    return NextResponse.json({
      enabled: true,
      provider: "elevenlabs",
      configuredVoiceId: process.env.ELEVENLABS_VOICE_ID?.trim() || null,
      voices: (voices.voices ?? []).map((v) => ({
        id: v.voice_id,
        name: v.name,
        labels: v.labels ?? {},
      })),
      models: models
        .filter((m) => m.can_do_text_to_speech !== false)
        .map((m) => ({ id: m.model_id, name: m.name })),
    });
  } catch (err) {
    return NextResponse.json({
      enabled: false,
      reason: err instanceof Error ? err.message : String(err),
    });
  }
}

export async function POST(req: NextRequest) {
  const guard = await requireUser({ plan: true });
  if ("response" in guard) return guard.response;
  // This request runs on this account's own keys from here on.
  enterUser(guard.user.id, guard.user.role === "owner");
  // Out of voice minutes: the client falls back to the computer's own voice.
  const limit = voiceLimitReached(guard.user);
  if (limit) return NextResponse.json({ error: limit }, { status: 429 });
  if (process.env.IMEX_VOICE_PROVIDER === "fish") {
    const { text, lang } = await req.json() as { text?: unknown; lang?: unknown };
    if (typeof text !== "string" || !text.trim()) return NextResponse.json({ error: "text is required" }, { status: 400 });
    if (text.length > 4000) return NextResponse.json({ error: "Speech text is too long." }, { status: 413 });
    if (!cred("FISH_AUDIO_API_KEY")?.trim()) return NextResponse.json({ error: "FISH_AUDIO_API_KEY is not set." }, { status: 503 });
    try {
      const speech = await generateFishSpeech(text, req.signal, guard.persona.voice, lang === "ur" || lang === "en" ? lang : undefined);
      addVoiceSeconds(guard.user, spokenSeconds(text));
      return NextResponse.json(speech);
    } catch (error) {
      return NextResponse.json({ error: error instanceof Error ? error.message : "Speech generation failed." }, { status: 502 });
    }
  }
  if (process.env.IMEX_VOICE_PROVIDER === "gemini") {
    const { text } = await req.json() as { text?: unknown };
    if (typeof text !== "string" || !text.trim()) return NextResponse.json({ error: "text is required" }, { status: 400 });
    if (text.length > 4000) return NextResponse.json({ error: "Speech text is too long." }, { status: 413 });
    try {
      const speech = await generateGeminiSpeech(text);
      addVoiceSeconds(guard.user, spokenSeconds(text));
      return NextResponse.json(speech);
    } catch (error) {
      return NextResponse.json({ error: error instanceof Error ? error.message : "Speech generation failed." }, { status: 502 });
    }
  }
  // System speech was chosen on purpose: decline quietly, with nothing to warn about.
  if ((process.env.IMEX_VOICE_PROVIDER || "system") === "system") {
    return NextResponse.json({ error: "" }, { status: 503 });
  }
  const apiKey = key();
  const voiceId = process.env.ELEVENLABS_VOICE_ID?.trim();

  // 503 rather than 500: the client treats it as "not configured" and falls
  // back to the system voice for the rest of the session instead of retrying.
  if (!apiKey) {
    return NextResponse.json(
      { error: "ELEVENLABS_API_KEY is not set." },
      { status: 503 }
    );
  }
  if (!voiceId) {
    return NextResponse.json(
      { error: "ELEVENLABS_VOICE_ID is not set. GET /api/tts lists the voices on your account." },
      { status: 503 }
    );
  }

  const { text } = (await req.json()) as { text?: string };
  if (typeof text !== "string" || !text.trim()) {
    return NextResponse.json({ error: "text is required" }, { status: 400 });
  }

  if (text.length > 4000) return NextResponse.json({ error: "Speech text is too long." }, { status: 413 });

  try {
    const res = await fetch(
      `${API}/text-to-speech/${encodeURIComponent(voiceId)}/with-timestamps`,
      {
        method: "POST",
        signal: AbortSignal.any([req.signal, AbortSignal.timeout(15000)]),
        headers: { "xi-api-key": apiKey, "content-type": "application/json" },
        body: JSON.stringify({
          text,
          model_id: process.env.ELEVENLABS_MODEL_ID?.trim() || DEFAULT_MODEL,
          voice_settings: {
            // A shade below the default, which reads as more expressive —
            // this is a colleague talking, not an audiobook.
            stability: 0.4,
            similarity_boost: 0.75,
            style: 0,
            use_speaker_boost: false,
          },
        }),
      }
    );

    if (!res.ok) {
      const detail = await explain(res);
      // A bad key or an exhausted quota won't fix itself on retry, so these
      // are reported as "not configured" too and the client stops asking.
      const status = /quota|credit|rate.limit/i.test(detail) ? 502 : res.status === 401 || res.status === 403 ? 503 : 502;
      return NextResponse.json(
        { error: `ElevenLabs ${res.status}: ${detail}` },
        { status }
      );
    }

    const body = (await res.json()) as {
      audio_base64: string;
      alignment?: {
        characters: string[];
        character_start_times_seconds: number[];
        character_end_times_seconds: number[];
      };
    };

    return NextResponse.json({
      audioBase64: body.audio_base64,
      mimeType: "audio/mpeg",
      // `alignment` maps to the text as submitted, so its indices line up with
      // the string the caption code is already holding. `normalized_alignment`
      // would not.
      alignment: body.alignment ?? null,
    });
  } catch (err) {
    console.error("[tts]", err);
    return NextResponse.json(
      { error: err instanceof Error ? err.message : String(err) },
      { status: 502 }
    );
  }
}
