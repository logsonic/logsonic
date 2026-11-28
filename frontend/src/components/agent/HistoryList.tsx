import { Download, Pencil, Search, Trash2 } from 'lucide-react';
import { useEffect, useMemo, useState, type KeyboardEvent } from 'react';

import { downloadSession } from '@/lib/agent-export';
import { plural } from '@/lib/agent-turns';
import { useAgentStore, type AgentSession } from '@/stores/useAgentStore';

export function relativeTime(ms: number, now = Date.now()): string {
  const minutes = Math.round((now - ms) / 60000);
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} h ago`;
  return new Date(ms).toLocaleDateString();
}

/** Sessions whose title or questions contain every word of the filter. */
export function filterSessions(sessions: AgentSession[], filter: string): AgentSession[] {
  const words = filter.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return sessions;
  return sessions.filter((session) => {
    const haystack = [session.title, ...session.turns.map((turn) => turn.user)]
      .join('\n')
      .toLowerCase();
    return words.every((word) => haystack.includes(word));
  });
}

type Undo = { session: AgentSession; index: number };

function Row({
  session,
  active,
  locked,
  onPick,
  onDelete,
}: {
  session: AgentSession;
  active: boolean;
  locked: boolean;
  onPick: () => void;
  onDelete: () => void;
}) {
  const renameSession = useAgentStore((state) => state.renameSession);
  const [editing, setEditing] = useState(false);
  const [title, setTitle] = useState(session.title);
  const save = () => {
    renameSession(session.id, title);
    setEditing(false);
  };
  const onKey = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      save();
    } else if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      setTitle(session.title);
      setEditing(false);
    }
  };
  return (
    <li className={active ? 'is-active' : undefined}>
      {editing ? (
        <input
          className="ls-history-rename"
          aria-label="Investigation name"
          value={title}
          autoFocus
          onChange={(event) => setTitle(event.target.value)}
          onKeyDown={onKey}
          onBlur={save}
        />
      ) : (
        <button
          type="button"
          className="ls-history-open"
          disabled={locked}
          aria-current={active ? 'true' : undefined}
          title={locked ? 'Finish or stop the current run first' : undefined}
          onClick={onPick}
        >
          <strong>{session.title}</strong>
          <small>
            {plural(session.turns.length, 'question')}, {relativeTime(session.updatedAt)}
          </small>
        </button>
      )}
      <span className="ls-history-actions">
        <button
          type="button"
          aria-label={`Rename ${session.title}`}
          title="Rename"
          onClick={() => {
            setTitle(session.title);
            setEditing(true);
          }}
        >
          <Pencil size={12} />
        </button>
        <button
          type="button"
          aria-label={`Export ${session.title} as Markdown`}
          title="Export as Markdown"
          onClick={() => downloadSession(session)}
        >
          <Download size={13} />
        </button>
        <button
          type="button"
          className="ls-history-delete"
          aria-label={`Delete ${session.title}`}
          title="Delete"
          disabled={locked}
          onClick={onDelete}
        >
          <Trash2 size={13} />
        </button>
      </span>
    </li>
  );
}

export function HistoryList({
  sessions,
  activeId,
  onPick,
  locked,
}: {
  sessions: AgentSession[];
  activeId: string | null;
  onPick: () => void;
  locked: boolean;
}) {
  const selectSession = useAgentStore((state) => state.selectSession);
  const deleteSession = useAgentStore((state) => state.deleteSession);
  const restoreSession = useAgentStore((state) => state.restoreSession);
  const [filter, setFilter] = useState('');
  const [undo, setUndo] = useState<Undo | null>(null);
  const shown = useMemo(() => filterSessions(sessions, filter), [sessions, filter]);

  useEffect(() => {
    if (!undo) return;
    const timer = window.setTimeout(() => setUndo(null), 6000);
    return () => window.clearTimeout(timer);
  }, [undo]);

  return (
    <div className="ls-history-wrap">
      {sessions.length > 3 && (
        <label className="ls-history-filter">
          <Search size={13} aria-hidden="true" />
          <span className="sr-only">Filter investigations</span>
          <input
            type="search"
            value={filter}
            placeholder="Filter investigations"
            onChange={(event) => setFilter(event.target.value)}
          />
        </label>
      )}
      {undo && (
        <div className="ls-history-undo" role="status">
          <span>Deleted “{undo.session.title}”.</span>
          <button
            type="button"
            onClick={() => {
              restoreSession(undo.session, undo.index);
              setUndo(null);
            }}
          >
            Undo
          </button>
        </div>
      )}
      {sessions.length === 0 ? (
        <p className="ls-history-empty">Past investigations appear here.</p>
      ) : shown.length === 0 ? (
        <p className="ls-history-empty">No investigation matches “{filter}”.</p>
      ) : (
        <ul className="ls-history" aria-label="Past investigations">
          {shown.map((session) => (
            <Row
              key={session.id}
              session={session}
              active={session.id === activeId}
              locked={locked}
              onPick={() => {
                selectSession(session.id);
                onPick();
              }}
              onDelete={() => {
                const index = sessions.findIndex((s) => s.id === session.id);
                deleteSession(session.id);
                setUndo({ session, index });
              }}
            />
          ))}
        </ul>
      )}
    </div>
  );
}
