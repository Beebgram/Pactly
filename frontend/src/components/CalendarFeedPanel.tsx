import { useEffect, useState } from "react";

import { apiDelete, apiGet, apiPost } from "../api/client";
import type { Session } from "../wallet";

interface FeedToken {
  id: string;
  role: "client" | "provider";
  label: string | null;
  createdAt: number;
  lastUsedAt: number | null;
  active: boolean;
}

interface FeedTokenListResponse {
  feeds: FeedToken[];
}

interface CreatedFeed {
  id: string;
  role: "client" | "provider";
  label: string | null;
  token: string;
  feedPath: string;
}

/** Issue #353: create, rotate and revoke a private calendar subscription feed.
 * The full feed URL is shown once, immediately after creation or rotation;
 * the list below shows each feed with its last-use time (the device list). */
export function CalendarFeedPanel({ session, role }: { session: Session; role: "client" | "provider" }) {
  const [feeds, setFeeds] = useState<FeedToken[]>([]);
  const [label, setLabel] = useState("");
  const [newFeed, setNewFeed] = useState<CreatedFeed | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function refresh(): Promise<void> {
    try {
      const data = await apiGet<FeedTokenListResponse>("/me/calendar/feeds", session.token);
      setFeeds(data.feeds.filter((feed) => feed.role === role));
    } catch {
      setError("Could not load calendar feeds.");
    }
  }

  useEffect(() => {
    void refresh();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session.token, role]);

  async function handleCreate(): Promise<void> {
    setBusy(true);
    setError(null);
    try {
      const created = await apiPost<CreatedFeed>(
        "/me/calendar/feeds",
        { role, label: label.trim() || undefined },
        session.token,
      );
      setNewFeed(created);
      setLabel("");
      await refresh();
    } catch {
      setError("Could not create a calendar feed.");
    } finally {
      setBusy(false);
    }
  }

  async function handleRotate(id: string): Promise<void> {
    setBusy(true);
    setError(null);
    try {
      const rotated = await apiPost<CreatedFeed>(`/me/calendar/feeds/${id}/rotate`, {}, session.token);
      setNewFeed({ ...rotated, feedPath: rotated.feedPath });
      await refresh();
    } catch {
      setError("Could not rotate this calendar feed.");
    } finally {
      setBusy(false);
    }
  }

  async function handleRevoke(id: string): Promise<void> {
    setBusy(true);
    setError(null);
    try {
      await apiDelete<{ revoked: boolean }>(`/me/calendar/feeds/${id}`, session.token);
      if (newFeed?.id === id) setNewFeed(null);
      await refresh();
    } catch {
      setError("Could not revoke this calendar feed.");
    } finally {
      setBusy(false);
    }
  }

  const feedUrl = newFeed ? `${window.location.origin}/api${newFeed.feedPath}` : null;

  return (
    <section className="card" style={{ marginBottom: "var(--space-6)" }}>
      <h2 style={{ fontSize: "var(--text-18)", marginTop: 0 }}>Calendar feed</h2>
      <p style={{ marginTop: 0 }}>
        Subscribe from your calendar app to keep these bookings up to date. The link is private — anyone with it can read this feed.
      </p>
      <div style={{ display: "flex", gap: "var(--space-2)", flexWrap: "wrap" }}>
        <input
          type="text"
          className="input-text"
          placeholder="Label (optional), e.g. Phone calendar"
          value={label}
          maxLength={80}
          onChange={(event) => setLabel(event.target.value)}
        />
        <button type="button" className="button-primary" onClick={() => void handleCreate()} disabled={busy}>
          Create feed link
        </button>
      </div>
      {error && (
        <div className="banner banner--alert" role="alert" style={{ marginTop: "var(--space-3)" }}>
          <p>{error}</p>
        </div>
      )}
      {feedUrl && (
        <div className="banner" role="status" style={{ marginTop: "var(--space-3)" }}>
          <p>Copy this link into your calendar app. It is shown only now.</p>
          <code style={{ wordBreak: "break-all", display: "block", marginTop: "var(--space-2)" }}>{feedUrl}</code>
        </div>
      )}
      {feeds.length > 0 && (
        <ul style={{ listStyle: "none", padding: 0, marginTop: "var(--space-4)" }}>
          {feeds.map((feed) => (
            <li key={feed.id} style={{ display: "flex", justifyContent: "space-between", gap: "var(--space-2)", padding: "var(--space-2) 0", borderTop: "1px solid var(--border)" }}>
              <span>
                {feed.label || "Calendar feed"}
                {feed.lastUsedAt ? ` · last used ${new Date(feed.lastUsedAt * 1000).toLocaleString()}` : " · not used yet"}
              </span>
              {feed.active && (
                <span style={{ display: "flex", gap: "var(--space-2)" }}>
                  <button type="button" className="button-ghost" onClick={() => void handleRotate(feed.id)} disabled={busy}>
                    Rotate
                  </button>
                  <button type="button" className="button-ghost" onClick={() => void handleRevoke(feed.id)} disabled={busy}>
                    Revoke
                  </button>
                </span>
              )}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
