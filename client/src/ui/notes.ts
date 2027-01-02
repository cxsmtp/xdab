import type { Note } from '@xdab/shared';
import { cachedUser, deleteNote, fetchNoteAudio, getToken, listNotes, syncAll } from '../api';
import { pendingNotesFor, removePendingNote, savePendingNote, type PendingNote } from '../notesStore';
import { canRecord, startRecording, type ActiveRecording, type Recording } from '../recorder';
import { fmtTime, h, segmented } from './dom';

export interface NoteTarget {
  sessionId: string;
  /** The session was recorded on this phone / belongs to the signed-in player. */
  own: boolean;
}

/** Save a note on the phone and start uploading it. */
export async function addNote(target: NoteTarget, role: 'coach' | 'player', content: { text?: string; recording?: Recording }) {
  const note: PendingNote = {
    id: crypto.randomUUID(), sessionId: target.sessionId, own: target.own, role,
    kind: content.recording ? 'audio' : 'text', text: content.text ?? '',
    duration: content.recording?.duration ?? 0, createdAt: new Date().toISOString(),
    blob: content.recording?.blob, mime: content.recording?.mime,
  };
  await savePendingNote(note);
  void syncAll();
  return note;
}

/**
 * A record / stop button. One tap starts, the next tap stops and hands the
 * recording to `onDone`. Used on the live screen and in the notes panel.
 */
export function recordButton(label: string, onDone: (r: Recording) => void, onError: (msg: string) => void): HTMLButtonElement {
  let active: ActiveRecording | null = null;
  let timer = 0;
  let started = 0;
  const btn = h('button', { type: 'button', class: 'rec' }, label);
  const finish = async () => {
    if (!active) return;
    const a = active;
    active = null;
    clearInterval(timer);
    btn.classList.remove('on');
    btn.textContent = label;
    const r = await a.stop();
    if (r.blob.size && r.duration > 0.5) onDone(r);
  };
  btn.addEventListener('click', async () => {
    if (active) return void finish();
    if (!canRecord()) return onError('This browser cannot record audio.');
    btn.disabled = true;
    try {
      active = await startRecording(() => void finish());
      started = Date.now();
      btn.classList.add('on');
      const tick = () => (btn.textContent = `Stop · ${fmtTime((Date.now() - started) / 1000)}`);
      tick();
      timer = window.setInterval(tick, 500);
    } catch (e) {
      onError((e as Error).name === 'NotAllowedError' ? 'Microphone permission was denied.' : 'Could not start the microphone.');
    } finally {
      btn.disabled = false;
    }
  });
  return btn;
}

type Shown = { id: string; role: 'coach' | 'player'; kind: 'audio' | 'text'; text: string; duration: number; createdAt: string; who: string; mine: boolean; pending?: PendingNote; hasAudio: boolean };

/** The notes of one session: list, playback, and adding voice or text notes. */
export function notesPanel(target: NoteTarget, asCoach: boolean): HTMLElement {
  const list = h('ul', { class: 'notes' });
  const status = h('p', { class: 'hint', role: 'status' });
  let role: 'coach' | 'player' = 'coach';

  const refresh = async () => {
    const me = cachedUser();
    const pending = await pendingNotesFor(target.sessionId);
    let remote: Note[] = [];
    if (getToken()) {
      const r = await listNotes(target.sessionId);
      if (r.ok) remote = r.data;
    }
    const pendingIds = new Set(pending.map((p) => p.id));
    const shown: Shown[] = [
      ...remote.filter((n) => !pendingIds.has(n.id)).map((n) => ({
        id: n.id, role: n.role, kind: n.kind, text: n.text, duration: n.duration, createdAt: n.createdAt,
        who: n.author.name || 'Unnamed', mine: n.author.id === me?.id, hasAudio: n.hasAudio,
      })),
      ...pending.map((p) => ({
        id: p.id, role: p.role, kind: p.kind, text: p.text, duration: p.duration, createdAt: p.createdAt,
        who: me?.name || 'This phone', mine: true, pending: p, hasAudio: Boolean(p.blob),
      })),
    ].sort((a, b) => a.createdAt.localeCompare(b.createdAt));

    list.replaceChildren(
      ...(shown.length ? shown.map(item) : [h('li', { class: 'hint' }, 'No notes yet.')]),
    );
    if (!getToken() && pending.length) status.textContent = 'Notes are saved on this phone. Sign in to keep them and share them with your coach.';
  };

  const item = (n: Shown) => {
    const player = h('div', { class: 'note-audio' });
    const play = n.kind === 'audio'
      ? h('button', {
          type: 'button',
          disabled: !n.hasAudio,
          onclick: async () => {
            const blob = n.pending?.blob ?? (await fetchNoteAudio(n.id));
            if (!blob) return void (status.textContent = 'Could not load that recording.');
            const audio = h('audio', { controls: true, autoplay: true, src: URL.createObjectURL(blob) });
            player.replaceChildren(audio);
            play!.remove();
          },
        }, n.hasAudio ? `▶ Play (${fmtTime(n.duration)})` : 'Recording still uploading')
      : null;
    return h('li', { class: `note ${n.role}` },
      h('div', { class: 'note-head' },
        h('span', { class: 'badge' }, n.role === 'coach' ? 'Coach' : 'Player'),
        h('span', { class: 'hint' }, `${n.who} · ${new Date(n.createdAt).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })}${n.pending ? ' · not uploaded yet' : ''}`),
        n.mine && h('button', {
          type: 'button', class: 'mini danger', 'aria-label': 'Delete note',
          onclick: async () => {
            if (!confirm('Delete this note?')) return;
            if (n.pending) await removePendingNote(n.id);
            if (!n.pending || n.pending.metaSynced) await deleteNote(n.id);
            void refresh();
          },
        }, 'Delete'),
      ),
      n.text && h('p', {}, n.text),
      play, player,
    );
  };

  const save = async (content: { text?: string; recording?: Recording }) => {
    status.textContent = '';
    await addNote(target, asCoach ? 'coach' : role, content);
    await refresh();
    void syncAll().then(refresh);
  };

  const text = h('textarea', { rows: 2, maxLength: 4000, placeholder: 'Type a note…', 'aria-label': 'Note text' });
  const panel = h('section', { class: 'card' },
    h('h2', {}, 'Coach notes'),
    list,
    !asCoach && h('div', { class: 'field' },
      h('span', { class: 'hint' }, 'Who is speaking?'),
      segmented([{ value: 'coach', label: "Coach's feedback" }, { value: 'player', label: 'My own note' }], role, (v) => (role = v)),
    ),
    text,
    h('div', { class: 'actions' },
      recordButton('● Record voice note', (recording) => void save({ recording }), (msg) => (status.textContent = msg)),
      h('button', {
        type: 'button',
        onclick: () => {
          const t = text.value.trim();
          if (!t) return;
          text.value = '';
          void save({ text: t });
        },
      }, 'Add text note'),
    ),
    status,
  );
  void refresh();
  return panel;
}
