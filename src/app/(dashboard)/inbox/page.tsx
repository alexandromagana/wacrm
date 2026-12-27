"use client";

import { useState, useCallback, useEffect, useRef } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { useTranslations } from "next-intl";
import { createClient } from "@/lib/supabase/client";
import {
  CONVERSATION_SELECT,
  normalizeConversation,
} from "@/lib/inbox/conversations";
import type { Conversation, Message, Contact, ConversationStatus, Tag } from "@/types";
import { useRealtime } from "@/hooks/use-realtime";
import {
  playNotifySound,
  showDesktopNotification,
} from "@/lib/push/notify-sound";
import { ConversationList } from "@/components/inbox/conversation-list";
import { MessageThread } from "@/components/inbox/message-thread";
import { ContactSidebar } from "@/components/inbox/contact-sidebar";
import {
  Sheet,
  SheetContent,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet";
import { toast } from "sonner";
import { WifiOff } from "lucide-react";
import { cn } from "@/lib/utils";

// Remembers the agent's show/hide choice for the desktop contact panel
// across reloads and sessions (device-scoped, like the theme prefs).
const CONTACT_PANEL_STORAGE_KEY = "wacrm:inbox:contact-panel-open";

// Where the contact panel stops being a slide-over and docks as a
// column. Mirrors the `lg:` breakpoint the panel's own classes use.
const CONTACT_PANEL_DOCK_MIN_PX = 1024;

export default function InboxPage() {
  const t = useTranslations("Inbox.page");
  const router = useRouter();
  const searchParams = useSearchParams();
  /**
   * `?c=<id>` deep-link support. Used when landing here from the
   * dashboard's recent-conversations list so the right thread opens
   * automatically instead of showing the empty center panel.
   */
  const deepLinkConvId = searchParams.get("c");

  const [conversations, setConversations] = useState<Conversation[]>([]);
  const [activeConversation, setActiveConversation] =
    useState<Conversation | null>(null);
  const [activeContact, setActiveContact] = useState<Contact | null>(null);
  const [messages, setMessages] = useState<Message[]>([]);
  const [whatsappConnected, setWhatsappConnected] = useState<boolean | null>(
    null
  );
  /**
   * Bumped whenever we want children (ConversationList, MessageThread)
   * to refetch from the DB — used as a safety net against missed
   * realtime events. Bumped on WS reconnect and on tab visibility →
   * visible. The initial mount fetches don't depend on this; they fire
   * once on conversationId-change as usual.
   */
  const [resyncToken, setResyncToken] = useState(0);

  /**
   * Whether the desktop contact sidebar (tags / deals / notes) is shown.
   * Defaults to `true` (the historical behaviour) and is restored from
   * localStorage after mount. We deliberately do NOT read localStorage in
   * the initializer: the server renders with `true`, so reading a stored
   * `false` synchronously would produce a hydration mismatch. The effect
   * below reconciles to the stored value right after mount instead.
   */
  const [contactPanelOpen, setContactPanelOpen] = useState(true);
  // Mobile-only slide-over. Deliberately not persisted the way the
  // desktop panel is: on a phone this is a thing you open to check
  // something, not a layout preference.
  const [contactSheetOpen, setContactSheetOpen] = useState(false);

  // Close it when the viewport grows past the docked panel's breakpoint
  // (rotating a phone to landscape is enough). Hiding the sheet with a
  // `lg:hidden` class instead would leave its overlay mounted: the
  // panel goes invisible but its fixed inset-0 backdrop keeps swallowing
  // every click and holds body scroll locked, freezing the desktop UI.
  useEffect(() => {
    const mq = window.matchMedia(`(min-width: ${CONTACT_PANEL_DOCK_MIN_PX}px)`);
    const sync = () => {
      if (mq.matches) setContactSheetOpen(false);
    };
    sync();
    mq.addEventListener("change", sync);
    return () => mq.removeEventListener("change", sync);
  }, []);
  useEffect(() => {
    try {
      const stored = localStorage.getItem(CONTACT_PANEL_STORAGE_KEY);
      if (stored !== null) setContactPanelOpen(stored === "true");
    } catch {
      // localStorage can throw in private-browsing / sandboxed contexts.
    }
  }, []);

  const handleToggleContactPanel = useCallback(() => {
    setContactPanelOpen((prev) => {
      const next = !prev;
      try {
        localStorage.setItem(CONTACT_PANEL_STORAGE_KEY, String(next));
      } catch {
        // Persistence is best-effort; ignore storage failures.
      }
      return next;
    });
  }, []);

  // Fire the deep-link auto-select exactly once per URL — subsequent
  // list refreshes (realtime, manual refetch) must not snap the user
  // back to the deep-linked conversation if they've already clicked
  // elsewhere.
  const autoSelectedForDeepLinkRef = useRef<string | null>(null);

  // Tracks conversations whose hydrate fetch is currently in flight. The
  // conv-INSERT and the first-message-INSERT events both call into
  // hydrateConversation; the dedupe here keeps it at one refetch per
  // new conversation even when both events arrive within milliseconds.
  const hydratingConvIdsRef = useRef<Set<string>>(new Set());

  /**
   * Synchronous mirror of the conversation ids currently in `conversations`
   * state. Event handlers need to know "do we already have this conv?"
   * without waiting for a setState updater to run — updaters fire during
   * reconciliation, *after* the synchronous handler code returns, so a
   * `let foundInList = false; setState(p => { foundInList = ...; return ... })`
   * flag reads as `false` in the same tick (this exact bug shipped in #105
   * and caused #106: every incoming message and every status flip fired a
   * redundant DB hydrate, swamping the supabase client and starving the
   * realtime channel). The ref is kept in sync via the effect below.
   */
  const knownConvIdsRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    const next = new Set<string>();
    for (const c of conversations) next.add(c.id);
    knownConvIdsRef.current = next;
  }, [conversations]);

  /**
   * Mirror of `activeConversation?.id` for the async deep-link resolver
   * below, which is created once (empty deps) and so can't read the
   * state directly. Same trick as `knownConvIdsRef` above.
   */
  const activeConvIdRef = useRef<string | null>(null);
  useEffect(() => {
    activeConvIdRef.current = activeConversation?.id ?? null;
  }, [activeConversation?.id]);

  // Pull the conversation row with its `contact` joined and merge it
  // into state. Needed because Supabase Realtime payloads only carry the
  // row's own columns — a brand-new conversation arrives without a
  // contact, which surfaced as "Unknown" names, empty avatars, and
  // (when the conv-INSERT event was delayed past the message-INSERT)
  // conversations stuck on "No messages yet" until the user reloaded.
  // Also self-heals if a realtime event was missed: callers can invoke
  // this whenever they reference a conversation id they don't recognise.
  const hydrateConversation = useCallback(async (convId: string) => {
    if (hydratingConvIdsRef.current.has(convId)) return;
    hydratingConvIdsRef.current.add(convId);
    try {
      const supabase = createClient();
      const { data, error } = await supabase
        .from("conversations")
        .select(CONVERSATION_SELECT)
        .eq("id", convId)
        .maybeSingle();
      if (error) {
        // Supabase errors have non-enumerable properties — log fields
        // explicitly so the console message isn't just `{}`.
        console.error("Failed to hydrate conversation:", {
          message: error.message,
          details: error.details,
          hint: error.hint,
          code: error.code,
        });
        return;
      }
      if (!data) return;
      const fetched = normalizeConversation(data);
      setConversations((prev) => {
        const existing = prev.find((c) => c.id === fetched.id);
        if (existing) {
          // Already in state — keep its fields (a realtime UPDATE may
          // have landed while the fetch was in flight and patched
          // last_message_text / unread_count to fresher values than
          // the row we just read). Only backfill `contact`, which the
          // realtime payloads never carry.
          return prev.map((c) =>
            c.id === fetched.id
              ? { ...c, contact: c.contact ?? fetched.contact }
              : c,
          );
        }
        return [fetched, ...prev];
      });
    } finally {
      hydratingConvIdsRef.current.delete(convId);
    }
  }, []);

  // Check WhatsApp connection status on mount
  useEffect(() => {
    const checkConnection = async () => {
      const supabase = createClient();
      const {
        data: { session },
      } = await supabase.auth.getSession();
      const user = session?.user;

      if (!user) return;

      // whatsapp_config is one-row-per-account post-multi-user, so
      // the previous `.eq('user_id', user.id)` would miss the row
      // for any teammate who didn't personally save the config —
      // the "WhatsApp not connected" banner would show in the
      // shared inbox even though the admin had it configured.
      // Resolve account_id via the profile and query by that.
      const { data: profile } = await supabase
        .from("profiles")
        .select("account_id")
        .eq("user_id", user.id)
        .maybeSingle();
      const accountId = profile?.account_id as string | undefined;
      if (!accountId) {
        setWhatsappConnected(false);
        return;
      }

      const { data } = await supabase
        .from("whatsapp_config")
        .select("status")
        .eq("account_id", accountId)
        .maybeSingle();

      setWhatsappConnected(data?.status === "connected");
    };

    checkConnection();
  }, []);

  // Handle realtime message events
  const handleMessageEvent = useCallback(
    (event: { eventType: string; new: Message; old: Partial<Message> }) => {
      const newMsg = event.new;

      if (event.eventType === "INSERT") {
        // Audible + desktop alert for an office machine that has the
        // inbox open but isn't being watched. Complements Web Push
        // rather than duplicating it: with the tab open, Realtime beats
        // the push round-trip, and the shared notification tag keeps
        // the two from showing twice.
        const isWatchingThisThread =
          activeConversation?.id === newMsg.conversation_id &&
          document.visibilityState === "visible";

        if (newMsg.sender_type === "customer" && !isWatchingThisThread) {
          playNotifySound();
          const contactName = conversations.find(
            (c) => c.id === newMsg.conversation_id,
          )?.contact?.name;
          showDesktopNotification(
            contactName || t("newMessage"),
            newMsg.content_text || `[${newMsg.content_type}]`,
            newMsg.conversation_id,
            () => router.push(`/inbox?c=${newMsg.conversation_id}`),
          );
        }

        // Add to messages if it belongs to active conversation
        if (
          activeConversation &&
          newMsg.conversation_id === activeConversation.id
        ) {
          setMessages((prev) => {
            // Avoid duplicates
            if (prev.some((m) => m.id === newMsg.id)) return prev;
            // Replace optimistic message if it exists
            const withoutOptimistic = prev.filter(
              (m) => !m.id.startsWith("temp-")
            );
            return [...withoutOptimistic, newMsg];
          });
        }

        // Update conversation list preview. We need to know *synchronously*
        // whether the conv is already in state to decide between patching
        // the preview and triggering a hydrate — see the comment on
        // knownConvIdsRef for why a closure flag inside the updater would
        // always read false here.
        if (knownConvIdsRef.current.has(newMsg.conversation_id)) {
          // Same rules as the server: an automation template (a nudge to
          // someone who went quiet) doesn't count as activity, and only
          // the customer's own messages are unread.
          const isAutomationTemplate =
            newMsg.sender_type === "bot" && newMsg.content_type === "template";
          setConversations((prev) =>
            prev.map((c) =>
              c.id === newMsg.conversation_id
                ? {
                    ...c,
                    last_message_text: newMsg.content_text ?? "",
                    last_message_at: isAutomationTemplate
                      ? c.last_message_at
                      : newMsg.created_at,
                    unread_count:
                      activeConversation?.id === newMsg.conversation_id
                        ? 0
                        : newMsg.sender_type === "customer"
                          ? c.unread_count + 1
                          : c.unread_count,
                  }
                : c,
            ),
          );
        } else {
          // First time we're seeing this conv: the conv-INSERT event
          // hasn't landed yet, or was missed. Hydrate from the DB so
          // the row surfaces with its `contact` joined; the conv-UPDATE
          // event the webhook emits right after the message INSERT will
          // converge state when it arrives.
          hydrateConversation(newMsg.conversation_id);
        }
      }

      if (event.eventType === "UPDATE") {
        // Update message status
        setMessages((prev) =>
          prev.map((m) => (m.id === newMsg.id ? { ...m, ...newMsg } : m))
        );
      }
    },
    [activeConversation, hydrateConversation, conversations, router, t]
  );

  // Handle realtime conversation events
  const handleConversationEvent = useCallback(
    (event: {
      eventType: string;
      new: Conversation;
      old: Partial<Conversation>;
    }) => {
      const conv = event.new;

      if (event.eventType === "INSERT") {
        // Prepend immediately for snappy UX so the new conv shows in the
        // list right away, then hydrate to fill in the `contact` join
        // (realtime payloads never include joins). Skip both if we
        // already have the row — that shouldn't happen normally, but
        // out-of-order delivery would have us prepending a duplicate.
        if (!knownConvIdsRef.current.has(conv.id)) {
          setConversations((prev) => {
            if (prev.some((c) => c.id === conv.id)) return prev;
            return [conv, ...prev];
          });
          hydrateConversation(conv.id);
        }
      }

      if (event.eventType === "UPDATE") {
        if (knownConvIdsRef.current.has(conv.id)) {
          // If this UPDATE is for the conv the user is currently viewing,
          // suppress the incoming unread_count — the user is reading it
          // RIGHT NOW, so any positive value would just flicker the badge
          // back on for the ~100ms it takes for the reset effect's server
          // UPDATE to round-trip. Non-active convs take the value as-is.
          const isActive = activeConversation?.id === conv.id;
          setConversations((prev) =>
            prev.map((c) =>
              c.id === conv.id
                ? {
                    ...c,
                    ...conv,
                    unread_count: isActive ? 0 : conv.unread_count,
                  }
                : c,
            ),
          );
        } else {
          // UPDATE arrived before the INSERT (or after a missed INSERT)
          // — fetch the row so it surfaces with its contact joined. The
          // patch contained in `conv` will already be reflected in what
          // the hydrate fetch returns.
          hydrateConversation(conv.id);
        }

        // Update active conversation if it changed
        if (activeConversation && conv.id === activeConversation.id) {
          setActiveConversation((prev) =>
            prev ? { ...prev, ...conv } : prev
          );
        }
      }
    },
    [activeConversation, hydrateConversation]
  );

  // Subscribe to realtime. The `isConnected` flag below feeds the
  // reconnect resync: realtime is best-effort and events sent while the
  // WS was disconnected (laptop sleep, network blip, background-tab
  // throttle) are simply lost. We need a way to catch up.
  const { isConnected } = useRealtime({
    channelName: "inbox-realtime",
    onMessageEvent: handleMessageEvent,
    onConversationEvent: handleConversationEvent,
    enabled: true,
  });

  /**
   * Bump `resyncToken` whenever the realtime channel transitions from
   * disconnected → connected *after* the initial connect. The initial
   * connect is covered by the children's on-mount fetches; only later
   * reconnects need a manual refetch to fill the gap.
   *
   * Tracked via a `was-connected` ref rather than a count so that React
   * strict-mode's dev-only effect double-fire doesn't read as a
   * reconnect.
   */
  const wasConnectedRef = useRef(false);
  const initialConnectDoneRef = useRef(false);
  useEffect(() => {
    if (isConnected && !wasConnectedRef.current) {
      // false → true transition
      if (initialConnectDoneRef.current) {
        setResyncToken((n) => n + 1);
      } else {
        initialConnectDoneRef.current = true;
      }
    }
    wasConnectedRef.current = isConnected;
  }, [isConnected]);

  /**
   * Refetch when the tab regains focus. Background tabs may have their
   * WS throttled by the browser even without a full disconnect, so a
   * visibilitychange → visible is a reliable signal that we may have
   * missed events. Cheap to fire; the children dedupe on their own.
   */
  useEffect(() => {
    const onVisibility = () => {
      if (document.visibilityState === "visible") {
        setResyncToken((n) => n + 1);
      }
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, []);

  /**
   * Manual refresh trigger for the thread-header refresh button.
   * Bumps the same resyncToken the reconnect / visibility paths use,
   * so it goes through the existing dedupe & refetch plumbing — no
   * separate code path to keep in sync.
   */
  const handleManualRefresh = useCallback(() => {
    setResyncToken((n) => n + 1);
  }, []);

  /**
   * Open a `?c=<id>` the conversation list didn't hand us. The row can
   * be missing from a given snapshot — the list fetch raced the URL, or
   * the conversation is newer than the rows it returned — and silently
   * dropping the link left the user on the wrong thread (or none) with
   * no hint that the jump had failed. Fetch it by id instead, so a link
   * from Contacts / the dashboard / a notification always lands.
   */
  const deepLinkFetchRef = useRef<string | null>(null);
  const selectDeepLinkedConversation = useCallback(async (convId: string) => {
    if (deepLinkFetchRef.current === convId) return;
    deepLinkFetchRef.current = convId;
    const supabase = createClient();
    const { data, error } = await supabase
      .from("conversations")
      .select(CONVERSATION_SELECT)
      .eq("id", convId)
      .maybeSingle();
    if (error) {
      // Supabase errors have non-enumerable properties — log fields
      // explicitly so the console message isn't just `{}`.
      console.error("Failed to open deep-linked conversation:", {
        message: error.message,
        details: error.details,
        hint: error.hint,
        code: error.code,
      });
      // Leave both guards clear so the next list refresh can retry.
      deepLinkFetchRef.current = null;
      return;
    }
    // Resolved either way now: a row we can open, or one that's gone
    // (deleted, or not visible to this account). Consume the link so
    // later list refreshes don't refetch it on a loop.
    autoSelectedForDeepLinkRef.current = convId;
    if (!data) {
      // Nothing to open — say so in the console rather than leaving a
      // dead link looking like a mis-routed one.
      console.warn("Deep-linked conversation not found:", convId);
      return;
    }
    // Already the open thread: leave it strictly alone. Re-applying
    // would setMessages([]) on messages MessageThread has already
    // fetched, and since conversationId wouldn't change it never
    // refetches — the thread would read "No messages yet".
    if (activeConvIdRef.current === convId) return;
    const conv = normalizeConversation(data);
    setConversations((prev) =>
      prev.some((c) => c.id === conv.id) ? prev : [conv, ...prev],
    );
    setActiveConversation(conv);
    setActiveContact(conv.contact ?? null);
    setMessages([]);
  }, []);

  const handleConversationsLoaded = useCallback(
    (loaded: Conversation[]) => {
      setConversations(loaded);
      // Resolve a pending deep-link here rather than in an effect — this
      // is an event handler, so the setState calls below are allowed by
      // react-hooks/set-state-in-effect. Runs once per ?c=<id> URL value
      // via the ref, so realtime refreshes of the list can't snap the
      // user back to the deep-linked thread after they've navigated.
      // No `loaded.length` guard: an empty snapshot is exactly the case
      // that used to eat the link, and the by-id fallback below covers it.
      if (
        deepLinkConvId &&
        autoSelectedForDeepLinkRef.current !== deepLinkConvId
      ) {
        // If the deep-linked conversation is already the active one
        // (e.g. because the user clicked it in the list and we
        // router.replace()'d the URL, which made the ConversationList
        // refetch and land us back here), do NOT re-apply it. Doing so
        // would setMessages([]) on a thread whose messages have
        // already been loaded by MessageThread — and because
        // conversationId didn't change, MessageThread wouldn't
        // refetch. The thread would read "No messages yet" until a
        // full page reload rehydrated state from scratch.
        if (activeConversation?.id === deepLinkConvId) {
          autoSelectedForDeepLinkRef.current = deepLinkConvId;
          return;
        }
        const match = loaded.find((c) => c.id === deepLinkConvId);
        if (!match) {
          // This snapshot doesn't have the row. Go get it by id —
          // marking the link consumed here (as this block used to do
          // before looking) threw the navigation away for good.
          selectDeepLinkedConversation(deepLinkConvId);
          return;
        }
        // Only now is the link genuinely resolved.
        autoSelectedForDeepLinkRef.current = deepLinkConvId;
        setActiveConversation(match);
        setActiveContact(match.contact ?? null);
        setMessages([]);
        // Mirror the optimistic unread reset that handleSelectConversation
        // does — the user just deep-linked into this conv, treat that the
        // same as a click. Leaves activeConversation.unread_count alone so
        // the MessageThread reset effect still fires the server UPDATE.
        if (match.unread_count > 0) {
          setConversations((prev) =>
            prev.map((c) =>
              c.id === match.id ? { ...c, unread_count: 0 } : c,
            ),
          );
        }
      }
    },
    [deepLinkConvId, activeConversation?.id, selectDeepLinkedConversation]
  );

  /**
   * The list hands us its rows exactly once per mount (ConversationList
   * refetches only on `resyncToken`), so a `?c=<id>` that isn't readable
   * at that instant — or that changes afterwards — had nothing left to
   * carry it: the URL named one thread while the pane kept showing the
   * previous one. Resolve it here too. The work happens inside the async
   * helper, so no setState runs synchronously in this effect, and the
   * shared ref keeps it to once per URL value — a thread the user has
   * since navigated away from can't be snapped back.
   */
  useEffect(() => {
    if (!deepLinkConvId) return;
    if (autoSelectedForDeepLinkRef.current === deepLinkConvId) return;
    if (activeConvIdRef.current === deepLinkConvId) {
      autoSelectedForDeepLinkRef.current = deepLinkConvId;
      return;
    }
    selectDeepLinkedConversation(deepLinkConvId);
  }, [deepLinkConvId, selectDeepLinkedConversation]);

  const handleSelectConversation = useCallback(
    (conv: Conversation) => {
      // Re-clicking the already-active conversation would clear the
      // messages array, but the fetch effect in MessageThread only re-runs
      // when conversationId changes — so messages would stay empty until
      // the user navigated away and back. Bail out early instead.
      if (activeConversation?.id === conv.id) return;
      setActiveConversation(conv);
      setActiveContact(conv.contact ?? null);
      setMessages([]);
      // Optimistically clear the unread badge for this conv. The
      // server-side reset is fired by the unread-reset effect inside
      // MessageThread (which reads activeConversation.unread_count, not
      // the list copy — so we deliberately leave that intact below to
      // keep the effect firing), and the realtime UPDATE that comes
      // back will sync to 0 again as a no-op. Zeroing the list copy
      // here means the user sees the badge disappear the instant they
      // click instead of waiting for the round-trip — and it persists
      // even if the realtime UPDATE is dropped.
      setConversations((prev) =>
        prev.map((c) =>
          c.id === conv.id && c.unread_count > 0
            ? { ...c, unread_count: 0 }
            : c,
        ),
      );
      // Record the selection on the deep-link ref BEFORE we change the
      // URL. The router.replace below flips `deepLinkConvId`, which can
      // in turn cause ConversationList to refetch and eventually call
      // handleConversationsLoaded again. Without this line, the ref
      // still points at the previous value, the auto-select block
      // sees `ref !== deepLinkConvId`, fires a second time, and
      // clobbers the messages MessageThread just fetched.
      autoSelectedForDeepLinkRef.current = conv.id;
      // Reflect the selection in the URL so a refresh lands the user
      // back in the same thread, and so copy-paste links work. Use
      // replace() to avoid polluting browser history with every click.
      router.replace(`/inbox?c=${conv.id}`, { scroll: false });
    },
    [activeConversation?.id, router]
  );

  // Mobile "back" — deselect the conversation so the list pane comes
  // back. Also clears the ?c= param so a refresh lands on the list
  // instead of re-opening the thread the user just backed out of.
  const handleCloseConversation = useCallback(() => {
    setActiveConversation(null);
    setActiveContact(null);
    setMessages([]);
    // Clearing the ref lets the deep-link auto-selector fire again if
    // the user later visits /inbox?c=<same-id> — desirable UX.
    autoSelectedForDeepLinkRef.current = null;
    router.replace("/inbox", { scroll: false });
  }, [router]);


  const handleMessagesLoaded = useCallback((loaded: Message[]) => {
    setMessages(loaded);
  }, []);

  const handleNewMessage = useCallback((msg: Message) => {
    setMessages((prev) => {
      if (prev.some((m) => m.id === msg.id)) return prev;
      return [...prev, msg];
    });
  }, []);

  const handleUpdateMessage = useCallback(
    (id: string, updates: Partial<Message>) => {
      setMessages((prev) =>
        prev.map((m) => (m.id === id ? { ...m, ...updates } : m))
      );
    },
    []
  );

  const handleStatusChange = useCallback(
    (conversationId: string, status: ConversationStatus) => {
      setConversations((prev) =>
        prev.map((c) => (c.id === conversationId ? { ...c, status } : c))
      );
      if (activeConversation?.id === conversationId) {
        setActiveConversation((prev) => (prev ? { ...prev, status } : prev));
      }
    },
    [activeConversation]
  );

  const handleAssignChange = useCallback(
    (conversationId: string, assignedAgentId: string | null) => {
      setConversations((prev) =>
        prev.map((c) =>
          c.id === conversationId
            ? { ...c, assigned_agent_id: assignedAgentId ?? undefined }
            : c
        )
      );
      if (activeConversation?.id === conversationId) {
        setActiveConversation((prev) =>
          prev
            ? { ...prev, assigned_agent_id: assignedAgentId ?? undefined }
            : prev
        );
      }
    },
    [activeConversation]
  );

  // A tag edited in the contact panel. The list filters by tag from
  // its own copy of each contact, so patch that copy rather than wait
  // for the next resync to notice.
  const handleContactTagsChange = useCallback(
    (contactId: string, tags: Tag[]) => {
      setConversations((prev) =>
        prev.map((c) =>
          c.contact_id === contactId && c.contact
            ? { ...c, contact: { ...c.contact, tags } }
            : c
        )
      );
    },
    []
  );

  // On mobile (<lg) we show a SINGLE pane — either the list or the
  // thread — rather than cramming both side-by-side. Selecting a
  // conversation slides the thread in; the thread's back button pops
  // it back to the list. On lg+ both panes render side-by-side as
  // before, unchanged.
  const hasActiveConv = !!activeConversation;

  return (
    // Fills the viewport minus the top strip, which is 3rem on a phone
    // and gone entirely from lg up.
    <div className="-m-4 flex h-[calc(100vh-3rem)] flex-col overflow-hidden sm:-m-6 lg:h-screen">
      {/* WhatsApp connection banner — in the flex column, not absolute,
          so it pushes the panels down instead of overlapping them. */}
      {whatsappConnected === false && (
        // Danger, not warning: with WhatsApp disconnected nothing in
        // this screen can send.
        <div
          role="alert"
          className="flex shrink-0 items-center justify-center gap-2 border-b border-danger/30 bg-danger/10 px-4 py-2"
        >
          <WifiOff className="h-4 w-4 text-danger" aria-hidden />
          <p className="text-xs text-foreground">
            {t("whatsappNotConnected")}
          </p>
        </div>
      )}

      <div className="flex flex-1 overflow-hidden">
        {/* Left panel: Conversation list.
            Hidden on mobile when a conversation is selected so the
            thread can occupy the full width. Always visible on lg+. */}
        <div
          className={cn(
            // min-w-0 mirrors the thread panel below. Without it this
            // flex child keeps min-width:auto and can't shrink under the
            // list's content width, which on a phone stretched the
            // column to ~2480px and clipped the timestamps, the status
            // badges and three of the four filter tiles out of reach.
            "flex h-full min-w-0 flex-1 lg:flex-none",
            hasActiveConv ? "hidden lg:flex" : "flex",
          )}
        >
          <ConversationList
            activeConversationId={activeConversation?.id ?? null}
            onSelect={handleSelectConversation}
            conversations={conversations}
            onConversationsLoaded={handleConversationsLoaded}
            resyncToken={resyncToken}
          />
        </div>

        {/* Center panel: Message thread.
            Hidden on mobile when no conversation is selected so the
            list can occupy the full width. Always visible on lg+
            (shows its own empty-state if no thread is picked yet).

            `min-w-0` is load-bearing: without it, a single wide piece
            of content inside the thread (long quote preview, very
            long URL in a message body) forces the flex child past
            its share and pushes the contact-sidebar panel off-screen
            on the right. Issue #165. */}
        <div
          className={cn(
            "flex h-full min-w-0 flex-1 lg:flex",
            hasActiveConv ? "flex" : "hidden lg:flex",
          )}
        >
          <MessageThread
            conversation={activeConversation}
            contact={activeContact}
            messages={messages}
            onMessagesLoaded={handleMessagesLoaded}
            onNewMessage={handleNewMessage}
            onUpdateMessage={handleUpdateMessage}
            onStatusChange={handleStatusChange}
            onAssignChange={handleAssignChange}
            onBack={handleCloseConversation}
            resyncToken={resyncToken}
            onRefresh={handleManualRefresh}
            contactPanelOpen={contactPanelOpen}
            onToggleContactPanel={handleToggleContactPanel}
            onShowContactSheet={() => setContactSheetOpen(true)}
          />
        </div>

        {/* Right panel: Contact sidebar — desktop only, and only when the
            agent hasn't collapsed it via the thread-header toggle (#258).
            On mobile it's always hidden (the `lg:block` below), so the
            toggle — which is itself desktop-only — never affects it. */}
        {contactPanelOpen && (
          <div className="hidden lg:block">
            {/* Keyed so a note half-written for one customer is never
                saved on the next one opened. */}
            <ContactSidebar
              key={activeContact?.id ?? "none"}
              contact={activeContact}
              onTagsChange={handleContactTagsChange}
            />
          </div>
        )}

        {/* Same panel on a phone, as a slide-over. Deals, quote values,
            tags and notes are the reason an agent opens a chat at all,
            and docking a column at 375px isn't an option. Mounted only
            under lg so the desktop tree keeps a single instance. */}
        <Sheet open={contactSheetOpen} onOpenChange={setContactSheetOpen}>
          <SheetContent
            side="right"
            // The width classes need the same `data-[side=right]:`
            // prefix the primitive uses, otherwise its own w-3/4 wins on
            // specificity and twMerge treats them as separate keys.
            className="gap-0 p-0 data-[side=right]:w-[92vw] data-[side=right]:sm:max-w-md"
          >
            <SheetHeader className="border-b border-border px-4 py-3">
              <SheetTitle>{t("contactPanelTitle")}</SheetTitle>
            </SheetHeader>
            {/* Keyed so a note half-written for one customer is never
                saved on the next one opened. */}
            <ContactSidebar
              key={activeContact?.id ?? "none"}
              contact={activeContact}
              className="w-full border-l-0"
              onTagsChange={handleContactTagsChange}
            />
          </SheetContent>
        </Sheet>
      </div>
    </div>
  );
}
