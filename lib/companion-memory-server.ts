import { createClient } from '@/lib/supabase-server';
import {
  type CompanionMemory,
  type CompanionMemoryMap,
} from '@/lib/companion-memory';

// Server-side companion memory: turns the stored memory note into a real,
// AI-maintained summary instead of a mechanical clip of the last exchange,
// and saves it after conversations so the companion always carries the last
// conversations and the important details into the next session.
//
// Latency rule: this module is only ever called from after() callbacks or
// the dedicated memory route — never in the reply path — so a slow or
// failed memory write can never delay a chat response.

const OPENROUTER_API_KEY = process.env.OPENROUTER_API_KEY;
const MEMORY_MODEL = process.env.OPENROUTER_FACT_MODEL || 'deepseek/deepseek-v4-flash';
const MEMORY_MAX_CHARS = 1400;

type MemoryMessage = {
  role?: string;
  content?: string;
};

type MemoryUser = {
  id: string;
  user_metadata?: Record<string, unknown> | null;
};

function usesDeepSeekProviderRouting(model: string) {
  return model.includes('deepseek-v4') || model.includes('deepseek-v3.2');
}

function cleanText(value?: string) {
  return (value || '').replace(/\s+/g, ' ').trim();
}

function clip(value: string, maxLength: number) {
  if (value.length <= maxLength) return value;
  return `${value.slice(0, maxLength - 1).trim()}...`;
}

// Mechanical fallback used when the summary model is unavailable, so a
// memory note is still saved (same shape as the original clip behavior,
// but it no longer overwrites an existing AI summary with less).
export function buildFallbackMemory(
  messages: MemoryMessage[],
  mode?: string,
  previous?: CompanionMemory | null,
): CompanionMemory {
  const cleanMessages = messages
    .map((message) => ({
      role: message.role,
      content: cleanText(message.content),
    }))
    .filter(
      (message) =>
        message.content && (message.role === 'user' || message.role === 'assistant'),
    )
    .slice(-10);

  const lastUserMessage =
    [...cleanMessages].reverse().find((message) => message.role === 'user')?.content || '';
  const lastAssistantMessage =
    [...cleanMessages].reverse().find((message) => message.role === 'assistant')
      ?.content || '';

  return {
    summary: previous?.summary || '',
    lastUserMessage: clip(lastUserMessage, 260),
    lastAssistantMessage: clip(lastAssistantMessage, 360),
    updatedAt: new Date().toISOString(),
    mode: mode || previous?.mode || 'solo',
  };
}

// Ask the summary model to merge the previous memory note with the latest
// conversation into one updated note. Returns null on any failure so the
// caller can fall back without breaking the conversation.
export async function generateMemorySummary(
  previousSummary: string | undefined,
  messages: MemoryMessage[],
  companionName?: string,
): Promise<string | null> {
  if (!OPENROUTER_API_KEY) return null;

  const transcript = messages
    .map((message) => ({
      role:
        message.role === 'assistant' || message.role === 'companion'
          ? 'Companion'
          : message.role === 'user'
            ? 'User'
            : '',
      content: cleanText(message.content),
    }))
    .filter((message) => message.role && message.content)
    .slice(-30)
    .map((message) => `${message.role}: ${message.content}`)
    .join('\n');

  if (!transcript) return null;

  const requestBody: Record<string, unknown> = {
    model: MEMORY_MODEL,
    max_tokens: 420,
    temperature: 0.2,
    messages: [
      {
        role: 'system',
        content: `You maintain the private memory notes of an AI companion${companionName ? ` named ${companionName}` : ''} about the person they talk with. Merge the previous memory note with the latest conversation into ONE updated note, written in the second person ("He told you...", "You promised him..."). Keep everything still true from the previous note, add what is new, and quietly drop anything the user corrected or that no longer matters. Cover, in this order when present: who this person is and the personal details that matter (people in their life, work, tastes, boundaries); ongoing threads and topics you return to; plans, promises, or things either of you said you would do; how they have been feeling lately; and how the last conversation ended, including anything to follow up on next time. Plain sentences, no headings, no bullet lists. Maximum ${MEMORY_MAX_CHARS} characters — if you must choose, keep personal details and open threads over small talk.`,
      },
      {
        role: 'user',
        content: `PREVIOUS MEMORY NOTE:\n${previousSummary || '(none yet)'}\n\nLATEST CONVERSATION:\n${transcript}`,
      },
    ],
  };

  if (usesDeepSeekProviderRouting(MEMORY_MODEL)) {
    requestBody.provider = {
      only: ['venice', 'novita', 'morph', 'cloudflare'],
      allow_fallbacks: true,
    };
  }

  try {
    const response = await fetch('https://openrouter.ai/api/v1/chat/completions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${OPENROUTER_API_KEY}`,
        'HTTP-Referer': 'https://alyra-x-frontend.vercel.app',
        'X-Title': 'AlyraX',
      },
      body: JSON.stringify(requestBody),
      signal: AbortSignal.timeout(12_000),
    });

    if (!response.ok) return null;

    const data = (await response.json()) as {
      choices?: Array<{ message?: { content?: unknown } }>;
    };
    const content = data.choices?.[0]?.message?.content;
    if (typeof content !== 'string') return null;

    const summary = cleanText(content);
    return summary ? clip(summary, MEMORY_MAX_CHARS) : null;
  } catch {
    return null;
  }
}

// Save an updated memory note for one companion into the user's metadata.
// refreshSummary: run the AI merge (used when there is no summary yet, on a
// caller-chosen cadence, and at the end of voice calls). When false, only
// the cheap last-exchange fields move, and an existing summary is kept.
export async function saveCompanionMemory(
  user: MemoryUser,
  companionKey: string,
  messages: MemoryMessage[],
  options?: { mode?: string; refreshSummary?: boolean; companionName?: string },
): Promise<CompanionMemory | null> {
  try {
    const supabase = await createClient();

    const currentMetadata = (user.user_metadata || {}) as Record<string, unknown> & {
      alyrax_memories?: CompanionMemoryMap;
    };
    const currentMemories = (currentMetadata.alyrax_memories || {}) as CompanionMemoryMap;
    const previous = currentMemories[companionKey] || null;

    // Cadence guard: when a summary already exists and this call is not a
    // scheduled refresh, leave the stored note untouched — no metadata
    // write on every message.
    if (!options?.refreshSummary && previous?.summary) return previous;

    const base = buildFallbackMemory(messages, options?.mode, previous);

    let summary = previous?.summary || '';
    if (options?.refreshSummary || !summary) {
      const generated = await generateMemorySummary(
        previous?.summary,
        messages,
        options?.companionName,
      );
      if (generated) summary = generated;
    }

    const nextMemory: CompanionMemory = { ...base, summary };
    const nextMemories: CompanionMemoryMap = {
      ...currentMemories,
      [companionKey]: nextMemory,
    };

    const { error } = await supabase.auth.updateUser({
      data: {
        ...currentMetadata,
        alyrax_memories: nextMemories,
      },
    });

    if (error) throw error;
    return nextMemory;
  } catch (error) {
    console.error(
      'Companion memory save error:',
      error instanceof Error ? error.message : String(error),
    );
    return null;
  }
}
