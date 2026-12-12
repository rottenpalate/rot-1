import { createClient } from '@supabase/supabase-js';

const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_KEY
);

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization',
};

export default async (req, context) => {
  // Handle browser CORS preflight
  if (req.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }

  if (req.method !== 'POST') {
    return Response.json({ error: { message: 'Method Not Allowed' } }, { status: 405, headers: CORS_HEADERS });
  }

  // 1. Authenticate virtual key
  const authHeader = req.headers.get('authorization') || '';
  const virtualKey = authHeader.replace(/^Bearer\s+/i, '').trim();

  if (!virtualKey) {
    return Response.json({ error: { message: 'Missing API key.' } }, { status: 401, headers: CORS_HEADERS });
  }

  const { data: user } = await supabase
    .from('users')
    .select('id, credit_limit, credit_used, is_active')
    .eq('virtual_key', virtualKey)
    .single();

  if (!user || !user.is_active) {
    return Response.json({ error: { message: 'Invalid or suspended key.' } }, { status: 401, headers: CORS_HEADERS });
  }

  if (Number(user.credit_used) >= Number(user.credit_limit)) {
    return Response.json({ error: { message: 'Credit limit reached. Contact admin.' } }, { status: 402, headers: CORS_HEADERS });
  }

  // 2. Validate requested model
  let body;
  try {
    body = await req.json();
  } catch {
    return Response.json({ error: { message: 'Invalid JSON body.' } }, { status: 400, headers: CORS_HEADERS });
  }

  const { data: modelRow } = await supabase
    .from('models')
    .select('public_id, upstream_id, input_price, output_price')
    .eq('public_id', body.model)
    .eq('is_enabled', true)
    .single();

  if (!modelRow) {
    return Response.json(
      { error: { message: `Model "${body.model}" is unavailable or disabled.` } },
      { status: 403, headers: CORS_HEADERS }
    );
  }

  // Swap to real Geraikita model ID & request usage stats in stream
  body.model = modelRow.upstream_id;
  if (body.stream) {
    body.stream_options = { include_usage: true };
  }

  // 3. Forward request secretly to Geraikita
  const upstreamRes = await fetch(`${process.env.UPSTREAM_BASE_URL}/chat/completions`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${process.env.UPSTREAM_API_KEY}`,
    },
    body: JSON.stringify(body),
  });

  // If upstream returned an error, pass it through without charging the user
  if (!upstreamRes.ok) {
    const errText = await upstreamRes.text();
    return new Response(errText, {
      status: upstreamRes.status,
      headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' },
    });
  }

  const calcCost = (promptTokens, completionTokens) =>
    (promptTokens / 1_000_000) * Number(modelRow.input_price) +
    (completionTokens / 1_000_000) * Number(modelRow.output_price);

  // 4. Non-streaming path
  if (!body.stream) {
    const data = await upstreamRes.json();
    const promptTokens = data?.usage?.prompt_tokens || 0;
    const completionTokens = data?.usage?.completion_tokens || 0;
    const cost = calcCost(promptTokens, completionTokens);

    if (promptTokens > 0 || completionTokens > 0) {
      context.waitUntil(
        supabase.rpc('record_usage', {
          p_user_id: user.id,
          p_model: modelRow.public_id,
          p_prompt_tokens: promptTokens,
          p_completion_tokens: completionTokens,
          p_cost: cost,
        })
      );
    }

    return Response.json(data, { status: 200, headers: CORS_HEADERS });
  }

  // 5. Streaming path with SSE usage interceptor
  const decoder = new TextDecoder();
  let sseBuffer = '';
  let promptTokens = 0;
  let completionTokens = 0;

  const usageInterceptor = new TransformStream({
    transform(chunk, controller) {
      // Forward bytes immediately so streaming stays fast
      controller.enqueue(chunk);

      // Parse SSE lines in the background to catch the final `usage` object
      sseBuffer += decoder.decode(chunk, { stream: true });
      const lines = sseBuffer.split('\n');
      sseBuffer = lines.pop() || '';

      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed.startsWith('data:')) continue;
        const payload = trimmed.slice(5).trim();
        if (!payload || payload === '[DONE]') continue;

        try {
          const parsed = JSON.parse(payload);
          if (parsed.usage) {
            promptTokens = parsed.usage.prompt_tokens || promptTokens;
            completionTokens = parsed.usage.completion_tokens || completionTokens;
          }
        } catch {
          // Ignore partial or non-JSON SSE comments
        }
      }
    },
    flush() {
      if (promptTokens > 0 || completionTokens > 0) {
        const cost = calcCost(promptTokens, completionTokens);
        context.waitUntil(
          supabase.rpc('record_usage', {
            p_user_id: user.id,
            p_model: modelRow.public_id,
            p_prompt_tokens: promptTokens,
            p_completion_tokens: completionTokens,
            p_cost: cost,
          })
        );
      }
    },
  });

  const readable = upstreamRes.body.pipeThrough(usageInterceptor);

  return new Response(readable, {
    status: 200,
    headers: {
      ...CORS_HEADERS,
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
    },
  });
};

export const config = {
  path: '/v1/chat/completions',
};
