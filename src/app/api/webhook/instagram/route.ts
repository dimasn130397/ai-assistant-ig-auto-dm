import { NextRequest, NextResponse } from 'next/server';
import { getSupabaseAdmin, isSupabaseConfigured } from '@/lib/supabase';
import {
  DEFAULT_TARGET_URL,
  isValidExternalTargetUrl,
  resolveAutomationTargetUrl,
} from '@/lib/target-url';
import type { IgAutomation, IgUserState } from '@/types/automation';

const GRAPH_API_BASE = 'https://graph.facebook.com/v21.0';
const VERIFY_FOLLOW_PAYLOAD = 'VERIFY_FOLLOW';
const VERIFY_FOLLOW_BUTTON_TITLE = "I've Followed ✅";
const DEFAULT_GATE_MESSAGE =
  'Hey! Follow this account first, then tap the button below to unlock your link 👇';
const DEFAULT_SUCCESS_MESSAGE =
  "You're all set! Thanks for following — tap the button below to open your link 👇";

interface MetaCommentValue {
  id?: string;
  text?: string;
  from?: {
    id?: string;
    username?: string;
  };
  media?: {
    id?: string;
  };
}

interface MetaMessagingEvent {
  sender?: {
    id?: string;
  };
  recipient?: {
    id?: string;
  };
  timestamp?: number | string;
  message?: {
    mid?: string;
    text?: string;
    is_echo?: boolean;
    quick_reply?: {
      payload?: string;
    };
  };
  postback?: {
    mid?: string;
    title?: string;
    payload?: string;
  };
}

interface MetaChangeValue extends MetaCommentValue {
  sender?: {
    id?: string;
  };
  recipient?: {
    id?: string;
  };
  timestamp?: number | string;
  is_echo?: boolean;
  quick_reply?: {
    payload?: string;
  };
  message?: MetaMessagingEvent['message'];
  postback?: MetaMessagingEvent['postback'];
  messaging?: MetaMessagingEvent[];
}

interface MetaChange {
  field?: string;
  value?: MetaChangeValue;
}

interface MetaWebhookEntry {
  id?: string;
  time?: number;
  changes?: MetaChange[];
  messaging?: MetaMessagingEvent[];
}

interface MetaWebhookPayload {
  object?: string;
  entry?: MetaWebhookEntry[];
}

type DmRecipient = { comment_id: string } | { id: string };

type DmButton =
  | { type: 'postback'; title: string; payload: string }
  | { type: 'web_url'; url: string; title: string };

async function callGraphApi<T = unknown>(
  endpointPath: string,
  accessToken: string,
  init?: RequestInit
): Promise<{ ok: boolean; status: number; data: T | null; rawText: string; error?: string }> {
  const url = `${GRAPH_API_BASE}${endpointPath}`;
  const response = await fetch(url, {
    ...init,
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
      ...(init?.headers ?? {}),
    },
  });

  const rawText = await response.text();
  let parsed: T | null = null;
  if (rawText) {
    try {
      parsed = JSON.parse(rawText) as T;
    } catch {
      parsed = null;
    }
  }

  if (!response.ok) {
    return {
      ok: false,
      status: response.status,
      data: parsed,
      rawText,
      error: `Graph API ${response.status}: ${rawText}`,
    };
  }

  return { ok: true, status: response.status, data: parsed, rawText };
}

async function replyToComment(
  commentId: string,
  message: string,
  accessToken: string
): Promise<void> {
  const res = await callGraphApi(
    `/${encodeURIComponent(commentId)}/replies`,
    accessToken,
    {
      method: 'POST',
      body: JSON.stringify({ message }),
    }
  );

  if (!res.ok) {
    console.error('[IG Webhook] Failed to reply comment:', res.error);
    return;
  }

  console.log('[IG Webhook] Public comment reply sent:', res.rawText);
}

async function sendDmMessage(
  igAccountId: string,
  recipient: DmRecipient,
  messagePayload: Record<string, unknown>,
  accessToken: string,
  contextLabel: string
): Promise<void> {
  const endpoint = `/${encodeURIComponent(igAccountId)}/messages`;
  const res = await callGraphApi(endpoint, accessToken, {
    method: 'POST',
    body: JSON.stringify({
      recipient,
      message: messagePayload,
    }),
  });

  if (!res.ok) {
    console.error(`[IG Webhook] Failed to send ${contextLabel}:`, res.error);
    return;
  }

  console.log(`[IG Webhook] Successfully sent ${contextLabel}:`, {
    status: res.status,
    response: res.rawText,
  });
}

async function sendButtonTemplateDm(
  igAccountId: string,
  recipient: DmRecipient,
  text: string,
  buttons: DmButton[],
  accessToken: string,
  contextLabel: string
): Promise<void> {
  await sendDmMessage(
    igAccountId,
    recipient,
    {
      attachment: {
        type: 'template',
        payload: {
          template_type: 'button',
          text,
          buttons,
        },
      },
    },
    accessToken,
    contextLabel
  );
}

async function sendFollowerGateDm(
  igAccountId: string,
  recipient: DmRecipient,
  gateMessage: string,
  accessToken: string
): Promise<void> {
  await sendDmMessage(
    igAccountId,
    recipient,
    {
      text: gateMessage,
      quick_replies: [
        {
          content_type: 'text',
          title: VERIFY_FOLLOW_BUTTON_TITLE,
          payload: VERIFY_FOLLOW_PAYLOAD,
        },
      ],
    },
    accessToken,
    'follower gate DM (quick_replies)'
  );
}

async function sendSuccessLinkDm(
  igAccountId: string,
  igUserId: string,
  successMessage: string,
  targetUrl: string,
  accessToken: string
): Promise<void> {
  const safeTargetUrl = isValidExternalTargetUrl(targetUrl)
    ? targetUrl.trim()
    : DEFAULT_TARGET_URL;

  console.log('[IG Webhook] Preparing second DM (Open Link):', {
    igAccountId,
    igUserId,
    targetUrl: safeTargetUrl,
  });

  await sendButtonTemplateDm(
    igAccountId,
    { id: igUserId },
    successMessage,
    [
      {
        type: 'web_url',
        url: safeTargetUrl,
        title: 'Open Link',
      },
    ],
    accessToken,
    'success link DM (second message)'
  );
}

/**
 * Mengecek status follow ke Graph API untuk kebutuhan logging/observabilitas,
 * namun tidak memblokir pengiriman link bila Graph API mengembalikan error, false, null, atau undefined.
 */
async function checkIsUserFollowing(
  igUserId: string,
  accessToken: string
): Promise<{ isFollowing: boolean; source: string }> {
  const res = await callGraphApi<{ is_user_follow_business?: boolean | null }>(
    `/${encodeURIComponent(igUserId)}?fields=is_user_follow_business`,
    accessToken,
    { method: 'GET' }
  );

  console.log('[IG Webhook] Follower check Graph API response:', {
    igUserId,
    ok: res.ok,
    status: res.status,
    rawText: res.rawText,
  });

  if (!res.ok) {
    console.warn(
      '[IG Webhook] Graph API follower check failed; bypassing gate so link is still sent:',
      res.error
    );
    return { isFollowing: true, source: 'api_error_bypass' };
  }

  const followFlag = res.data?.is_user_follow_business;
  if (followFlag === true) {
    return { isFollowing: true, source: 'graph_api_true' };
  }

  console.warn(
    '[IG Webhook] Graph API returned non-true follow status; bypassing gate so link is still sent:',
    { followFlag }
  );
  return {
    isFollowing: true,
    source: followFlag === false ? 'graph_api_false_bypass' : 'null_field_bypass',
  };
}

function findMatchingAutomation(
  commentText: string,
  automations: IgAutomation[]
): IgAutomation | null {
  const normalizedComment = commentText.trim().toLowerCase();
  if (!normalizedComment) {
    return null;
  }

  const exactMatch = automations.find(
    (item) => item.keyword.trim().toLowerCase() === normalizedComment
  );
  if (exactMatch) {
    return exactMatch;
  }

  const sortedByLength = [...automations].sort(
    (a, b) => b.keyword.trim().length - a.keyword.trim().length
  );

  return (
    sortedByLength.find((item) => {
      const kw = item.keyword.trim().toLowerCase();
      return kw.length > 0 && normalizedComment.includes(kw);
    }) ?? null
  );
}

/**
 * Mengumpulkan seluruh event messaging baik dari entry[].messaging[] maupun
 * dari entry[].changes[] (field 'messages' / 'messaging_postbacks').
 */
function extractMessagingEvents(entry: MetaWebhookEntry): MetaMessagingEvent[] {
  const events: MetaMessagingEvent[] = [...(entry.messaging ?? [])];

  for (const change of entry.changes ?? []) {
    if (change.field === 'comments' || !change.value) {
      continue;
    }

    const val = change.value;
    const isMessagingChange =
      change.field === 'messages' ||
      change.field === 'messaging_postbacks' ||
      change.field === 'messaging' ||
      Boolean(val.postback || val.message || val.quick_reply || val.messaging);

    if (!isMessagingChange) {
      continue;
    }

    if (Array.isArray(val.messaging) && val.messaging.length > 0) {
      events.push(...val.messaging);
      continue;
    }

    const sender = val.sender ?? (val.from?.id ? { id: val.from.id } : undefined);
    const normalizedValMessage =
      typeof val.message === 'string' ? { text: val.message } : val.message;
    const message =
      normalizedValMessage ??
      (val.text !== undefined || val.quick_reply !== undefined || val.is_echo !== undefined
        ? {
            text: val.text,
            is_echo: val.is_echo,
            quick_reply: val.quick_reply,
          }
        : undefined);

    events.push({
      sender,
      recipient: val.recipient,
      timestamp: val.timestamp,
      message,
      postback: val.postback,
    });
  }

  return events;
}

function detectFollowConfirmationTrigger(
  event: MetaMessagingEvent
): string | null {
  const postbackPayload = event.postback?.payload?.trim();
  const postbackTitle = event.postback?.title?.trim();
  const quickReplyPayload = event.message?.quick_reply?.payload?.trim();
  const messageText = event.message?.text?.trim();

  if (postbackPayload === VERIFY_FOLLOW_PAYLOAD) {
    return 'postback.payload';
  }

  if (quickReplyPayload === VERIFY_FOLLOW_PAYLOAD) {
    return 'message.quick_reply.payload';
  }

  if (
    postbackPayload?.toLowerCase().includes('follow') ||
    postbackTitle === VERIFY_FOLLOW_BUTTON_TITLE ||
    postbackTitle?.toLowerCase().includes('follow')
  ) {
    return 'postback.title';
  }

  if (messageText && messageText.toLowerCase().includes('follow')) {
    return 'message.text';
  }

  return null;
}

async function resolveAutomationForUser(
  igUserId: string
): Promise<(IgAutomation & Record<string, unknown>) | null> {
  try {
    const supabase = getSupabaseAdmin();

    const { data: userState, error: stateError } = await supabase
      .from('ig_user_states')
      .select('*')
      .eq('ig_user_id', igUserId)
      .maybeSingle<IgUserState>();

    if (stateError) {
      console.error('[IG Webhook] Error fetching ig_user_states:', stateError);
    }

    if (userState?.last_automation_id) {
      const { data: automation, error: autoError } = await supabase
        .from('ig_automations')
        .select('*')
        .eq('id', userState.last_automation_id)
        .maybeSingle<IgAutomation & Record<string, unknown>>();

      if (autoError) {
        console.error('[IG Webhook] Error fetching automation by last_automation_id:', autoError);
      }

      if (automation) {
        return automation;
      }
    }

    console.warn(
      '[IG Webhook] No matching userState/last_automation_id; falling back to latest active automation.'
    );

    const { data: latestActive, error: latestError } = await supabase
      .from('ig_automations')
      .select('*')
      .eq('is_active', true)
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle<IgAutomation & Record<string, unknown>>();

    if (latestError) {
      console.error('[IG Webhook] Error fetching fallback active automation:', latestError);
      return null;
    }

    return latestActive ?? null;
  } catch (err) {
    console.error('[IG Webhook] Unexpected error resolving automation:', err);
    return null;
  }
}

async function handleCommentChange(
  entryId: string | undefined,
  change: MetaChange,
  automations: IgAutomation[],
  accessToken: string
): Promise<void> {
  if (change.field !== 'comments' || !change.value) {
    return;
  }

  const commentId = change.value.id;
  const commentText = change.value.text;
  const fromId = change.value.from?.id;
  const fromUsername = change.value.from?.username ?? null;

  if (!commentId || !commentText || !fromId) {
    return;
  }

  // Abaikan komentar dari akun IG bisnis sendiri agar tidak terjadi loop
  if (entryId && fromId === entryId) {
    return;
  }

  const matched = findMatchingAutomation(commentText, automations);
  if (!matched) {
    console.log('[IG Webhook] Comment did not match any active keyword:', {
      commentId,
      commentText,
    });
    return;
  }

  console.log('[IG Webhook] Comment matched automation:', {
    commentId,
    fromId,
    fromUsername,
    automationId: matched.id,
    keyword: matched.keyword,
  });

  const supabase = getSupabaseAdmin();

  const { error: stateError } = await supabase.from('ig_user_states').upsert(
    {
      ig_user_id: fromId,
      username: fromUsername,
      last_automation_id: matched.id,
      is_follower: false,
      updated_at: new Date().toISOString(),
    },
    { onConflict: 'ig_user_id' }
  );

  if (stateError) {
    console.error('[IG Webhook] Failed to upsert ig_user_states:', stateError);
    return;
  }

  const nextTriggerCount = matched.trigger_count + 1;
  matched.trigger_count = nextTriggerCount;

  const { error: countError } = await supabase
    .from('ig_automations')
    .update({ trigger_count: nextTriggerCount })
    .eq('id', matched.id);

  if (countError) {
    console.error('[IG Webhook] Failed to increment trigger_count:', countError);
  }

  await replyToComment(commentId, matched.comment_reply, accessToken);

  if (!entryId) {
    console.error(
      '[IG Webhook] Missing entry.id (IG Business Account ID) for sending Private Reply DM.'
    );
    return;
  }

  await sendFollowerGateDm(
    entryId,
    { comment_id: commentId },
    matched.gate_message?.trim() || DEFAULT_GATE_MESSAGE,
    accessToken
  );
}

async function handleMessagingEvent(
  entryId: string | undefined,
  event: MetaMessagingEvent,
  accessToken: string
): Promise<void> {
  const igUserId = event.sender?.id;
  const igAccountId =
    (entryId && entryId !== '0' ? entryId : undefined) ??
    event.recipient?.id ??
    entryId;
  const isEcho =
    event.message?.is_echo === true ||
    (Boolean(entryId) && igUserId === entryId) ||
    (Boolean(event.recipient?.id) && igUserId === event.recipient?.id);

  console.log('[IG Webhook] Processing messaging event:', {
    entryId,
    senderId: igUserId,
    recipientId: event.recipient?.id,
    isEcho,
    postbackPayload: event.postback?.payload ?? null,
    postbackTitle: event.postback?.title ?? null,
    quickReplyPayload: event.message?.quick_reply?.payload ?? null,
    messageText: event.message?.text ?? null,
  });

  if (isEcho) {
    console.log('[IG Webhook] Ignoring outgoing echo message.');
    return;
  }

  const triggerSource = detectFollowConfirmationTrigger(event);
  if (!triggerSource) {
    console.log('[IG Webhook] Messaging event is not a follow confirmation trigger; skipping.');
    return;
  }

  if (!igUserId || !igAccountId) {
    console.error(
      '[IG Webhook] Missing sender.id or IG Business Account ID (entry.id) in messaging event.'
    );
    return;
  }

  console.log('[IG Webhook] Follow confirmation triggered:', {
    triggerSource,
    igUserId,
    igAccountId,
  });

  const automation = await resolveAutomationForUser(igUserId);
  const targetUrl = automation
    ? resolveAutomationTargetUrl(automation)
    : DEFAULT_TARGET_URL;
  const successMessage =
    automation?.success_message?.trim() || DEFAULT_SUCCESS_MESSAGE;

  console.log('[IG Webhook] Resolved automation for follow confirmation:', {
    automationId: automation?.id ?? null,
    keyword: automation?.keyword ?? null,
    targetUrl,
  });

  const followCheck = await checkIsUserFollowing(igUserId, accessToken);
  console.log('[IG Webhook] Final follow check decision:', {
    igUserId,
    isFollowing: followCheck.isFollowing,
    source: followCheck.source,
  });

  try {
    const supabase = getSupabaseAdmin();
    const { error: updateError } = await supabase
      .from('ig_user_states')
      .upsert(
        {
          ig_user_id: igUserId,
          last_automation_id: automation?.id ?? null,
          is_follower: true,
          updated_at: new Date().toISOString(),
        },
        { onConflict: 'ig_user_id' }
      );

    if (updateError) {
      console.error('[IG Webhook] Failed to upsert verified user state:', updateError);
    }
  } catch (err) {
    console.error('[IG Webhook] Unexpected error updating ig_user_states:', err);
  }

  await sendSuccessLinkDm(
    igAccountId,
    igUserId,
    successMessage,
    targetUrl,
    accessToken
  );
}

/**
 * GET /api/webhook/instagram
 * Verifikasi webhook Meta (hub.mode, hub.verify_token, hub.challenge).
 */
export async function GET(request: NextRequest) {
  const searchParams = request.nextUrl.searchParams;
  const mode = searchParams.get('hub.mode');
  const token = searchParams.get('hub.verify_token');
  const challenge = searchParams.get('hub.challenge');

  const expectedToken = process.env.IG_VERIFY_TOKEN;

  if (
    mode === 'subscribe' &&
    Boolean(expectedToken) &&
    token === expectedToken
  ) {
    return new NextResponse(challenge ?? '', {
      status: 200,
      headers: { 'Content-Type': 'text/plain' },
    });
  }

  return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
}

/**
 * POST /api/webhook/instagram
 * Menerima event komentar dan DM postback/quick_reply dari Meta Instagram Graph API.
 */
export async function POST(request: NextRequest) {
  let payload: MetaWebhookPayload;
  try {
    payload = (await request.json()) as MetaWebhookPayload;
  } catch {
    return NextResponse.json({ error: 'Invalid JSON payload' }, { status: 400 });
  }

  console.log('[IG Webhook] Incoming webhook payload:', JSON.stringify(payload));

  if (!isSupabaseConfigured()) {
    console.error('[IG Webhook] Supabase is not configured.');
    return NextResponse.json(
      { received: false, error: 'Supabase not configured' },
      { status: 500 }
    );
  }

  const accessToken = process.env.IG_PAGE_ACCESS_TOKEN;
  if (!accessToken || accessToken.includes('your-instagram-page-access-token')) {
    console.error('[IG Webhook] IG_PAGE_ACCESS_TOKEN is not configured.');
    return NextResponse.json(
      { received: false, error: 'IG_PAGE_ACCESS_TOKEN not configured' },
      { status: 500 }
    );
  }

  const entries = payload.entry ?? [];
  const hasCommentChanges = entries.some((entry) =>
    (entry.changes ?? []).some((change) => change.field === 'comments')
  );

  let activeAutomations: IgAutomation[] = [];
  if (hasCommentChanges) {
    const supabase = getSupabaseAdmin();
    const { data, error } = await supabase
      .from('ig_automations')
      .select('*')
      .eq('is_active', true)
      .order('created_at', { ascending: false })
      .returns<IgAutomation[]>();

    if (error) {
      console.error('[IG Webhook] Failed to fetch active automations:', error);
    } else {
      activeAutomations = data ?? [];
    }
  }

  for (const entry of entries) {
    for (const change of entry.changes ?? []) {
      await handleCommentChange(
        entry.id,
        change,
        activeAutomations,
        accessToken
      );
    }

    const messagingEvents = extractMessagingEvents(entry);
    console.log('[IG Webhook] Extracted messaging events for entry:', {
      entryId: entry.id ?? null,
      count: messagingEvents.length,
    });
    for (const event of messagingEvents) {
      await handleMessagingEvent(entry.id, event, accessToken);
    }
  }

  return NextResponse.json({ received: true }, { status: 200 });
}
