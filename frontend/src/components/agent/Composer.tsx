import { ArrowUp, Square } from 'lucide-react';
import {
  useEffect,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent,
  type RefObject,
} from 'react';

export type SlashCommand = { id: string; label: string; hint: string };

export const SLASH_COMMANDS: SlashCommand[] = [
  { id: 'new', label: '/new', hint: 'Start a new investigation' },
  { id: 'errors', label: '/errors', hint: 'What errors stand out, and when did they start?' },
  { id: 'spike', label: '/spike', hint: 'Find the biggest spike and explain it' },
  { id: 'compare', label: '/compare', hint: 'Compare the last hour with the hour before' },
  { id: 'import', label: '/import', hint: 'Import logs from a folder or file' },
  { id: 'export', label: '/export', hint: 'Save this investigation as Markdown' },
];

export type MenuState =
  | { type: 'slash'; items: SlashCommand[] }
  | { type: 'mention'; items: string[]; start: number; end: number };

/** The menu that fits the draft and caret, or null. Pure, for tests. */
export function composerMenu(draft: string, caret: number, sources: string[]): MenuState | null {
  const slash = /^\/(\w*)$/.exec(draft.slice(0, caret));
  if (slash && caret === draft.trimEnd().length) {
    const items = SLASH_COMMANDS.filter((command) => command.id.startsWith(slash[1].toLowerCase()));
    return items.length ? { type: 'slash', items } : null;
  }
  const mention = /(^|\s)@([\w.\-/]*)$/.exec(draft.slice(0, caret));
  if (mention && sources.length) {
    const query = mention[2].toLowerCase();
    const items = sources
      .filter((name) => name.toLowerCase().includes(query))
      .sort(
        (a, b) =>
          Number(!a.toLowerCase().startsWith(query)) - Number(!b.toLowerCase().startsWith(query))
      )
      .slice(0, 6);
    if (!items.length) return null;
    return { type: 'mention', items, start: caret - mention[2].length - 1, end: caret };
  }
  return null;
}

export function Composer({
  draft,
  setDraft,
  onSend,
  onStop,
  onCommand,
  pending,
  disabled,
  placeholder,
  sources,
  inputRef,
}: {
  draft: string;
  setDraft: (value: string) => void;
  onSend: () => void;
  onStop: () => void;
  onCommand: (id: string) => void;
  pending: boolean;
  disabled: boolean;
  placeholder: string;
  sources: string[];
  inputRef: RefObject<HTMLTextAreaElement>;
}) {
  const [caret, setCaret] = useState(0);
  const [active, setActive] = useState(0);
  const [dismissed, setDismissed] = useState<string | null>(null);
  const menuRef = useRef<HTMLUListElement>(null);
  const menu = dismissed === draft ? null : composerMenu(draft, caret, sources);
  const count = menu?.items.length ?? 0;

  useEffect(() => setActive(0), [menu?.type, count]);

  const autosize = () => {
    const el = inputRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 200)}px`;
  };
  useEffect(autosize, [draft, inputRef]);

  const choose = (index: number) => {
    if (!menu) return;
    if (menu.type === 'slash') {
      setDraft('');
      onCommand(menu.items[index].id);
      return;
    }
    const name = menu.items[index];
    const next = `${draft.slice(0, menu.start)}@${name} ${draft.slice(menu.end)}`;
    setDraft(next);
    const at = menu.start + name.length + 2;
    window.requestAnimationFrame(() => {
      inputRef.current?.setSelectionRange(at, at);
      setCaret(at);
    });
  };

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (menu && !event.nativeEvent.isComposing) {
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault();
        setActive((value) => (value + (event.key === 'ArrowDown' ? 1 : count - 1)) % count);
        return;
      }
      if (event.key === 'Enter' || event.key === 'Tab') {
        event.preventDefault();
        choose(active);
        return;
      }
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        setDismissed(draft);
        return;
      }
    }
    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      onSend();
    }
  };

  const submit = (event: FormEvent) => {
    event.preventDefault();
    onSend();
  };

  const optionId = (index: number) => `ls-agent-menu-${index}`;

  return (
    <form className="ls-agent-compose" onSubmit={submit}>
      {menu && (
        <ul
          ref={menuRef}
          id="ls-agent-menu"
          className="ls-agent-menu"
          role="listbox"
          aria-label={menu.type === 'slash' ? 'Quick actions' : 'Sources'}
        >
          {menu.type === 'slash'
            ? menu.items.map((command, index) => (
                <li
                  key={command.id}
                  id={optionId(index)}
                  role="option"
                  aria-selected={index === active}
                  className={index === active ? 'is-active' : undefined}
                  onMouseDown={(event) => {
                    event.preventDefault();
                    choose(index);
                  }}
                  onMouseEnter={() => setActive(index)}
                >
                  <code>{command.label}</code>
                  <span>{command.hint}</span>
                </li>
              ))
            : menu.items.map((name, index) => (
                <li
                  key={name}
                  id={optionId(index)}
                  role="option"
                  aria-selected={index === active}
                  className={index === active ? 'is-active' : undefined}
                  onMouseDown={(event) => {
                    event.preventDefault();
                    choose(index);
                  }}
                  onMouseEnter={() => setActive(index)}
                >
                  <code>@{name}</code>
                </li>
              ))}
        </ul>
      )}
      <label className="sr-only" htmlFor="ls-agent-input">
        Message the agent
      </label>
      <textarea
        id="ls-agent-input"
        ref={inputRef}
        value={draft}
        onChange={(event) => {
          setDraft(event.target.value);
          setCaret(event.target.selectionStart ?? event.target.value.length);
        }}
        onSelect={(event) => setCaret(event.currentTarget.selectionStart ?? 0)}
        onKeyDown={onKeyDown}
        rows={1}
        placeholder={placeholder}
        disabled={disabled}
        aria-autocomplete="list"
        aria-expanded={Boolean(menu)}
        aria-controls={menu ? 'ls-agent-menu' : undefined}
        aria-activedescendant={menu ? optionId(active) : undefined}
      />
      {pending ? (
        <button
          className="ls-agent-send is-stop"
          type="button"
          onClick={onStop}
          aria-label="Stop"
          title="Stop (Esc)"
        >
          <Square size={11} fill="currentColor" />
        </button>
      ) : (
        <button
          className="ls-agent-send"
          type="submit"
          disabled={!draft.trim() || disabled}
          aria-label="Send message"
          title="Send (Enter)"
        >
          <ArrowUp size={16} />
        </button>
      )}
    </form>
  );
}
