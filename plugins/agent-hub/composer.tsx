import { RichEditor, ComposerThread } from './rich-editor';
import { useContext, useEffect, useRef, useState, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent, type ReactNode, type TouchEvent } from 'react';
// bb cancels a transcription when its voice input stops running, as a chat hidden by a switch does; the chat page keeps a
// chat running (only out of sight) while its voice input is busy.
export const VOICE_BUSY = 'agent-hub:voice-busy';
import { experimental_ProviderModelPicker as ProviderModelPicker, type ExperimentalProviderModelPickerProps, experimental_PermissionModePicker as PermissionModePicker, type ExperimentalPermissionModePickerProps, experimental_Icon as Icon, experimental_ImageLightbox as ImageLightbox, experimental_VoiceInputTextarea as VoiceInputTextarea, useSdk } from '@get-bb/plugin-sdk/app';
import type { Attachment, SendOptions } from './contract';
import { Button } from './components/ui/button';
import './composer.css';

// Local previews for images uploaded in this session; after a reload the chip falls back to the file name.
const previews = new Map<string, string>();
const dropPreview = (path: string) => { const url = previews.get(path); if (url) { URL.revokeObjectURL(url); previews.delete(path); } };
const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);
export async function uploadAttachment(sdk: ReturnType<typeof useSdk>, projectId: string, file: File): Promise<Attachment> {
  const { type, path, name, mimeType, sizeBytes, sourceProjectId } = await sdk.projects.attachments.upload({ projectId, clientFile: file, ...(file.type ? { mimeType: file.type } : {}) });
  return { type, path, name, ...(mimeType ? { mimeType } : {}), ...(sizeBytes ? { sizeBytes } : {}), ...(sourceProjectId ? { sourceProjectId } : {}) };
}
// datetime-local value (local time) for a moment, and for the next whole hour.
export const localInput = (at: number) => new Date(at - new Date(at).getTimezoneOffset() * 60000).toISOString().slice(0, 16);
function nextHour() { const at = new Date(Date.now() + 3600e3); at.setMinutes(0, 0, 0); return localInput(at.getTime()); }

type Props = {
  label: string; value: string; onChange: (value: string) => void;
  attachments: Attachment[]; onAttachments: (update: (old: Attachment[]) => Attachment[]) => void;
  // Uploads go to the recipient thread's project; without one, attaching is off.
  projectId: string | null | undefined;
  onSend: (options?: SendOptions) => void; sendDisabled?: boolean; pending?: boolean;
  actions?: ReactNode; onPool?: () => void; autoFocus?: boolean; placeholder?: string;
  onBlur?: () => void;
  // The Inbox composer keeps edits made during a send; other boxes clear on success, so they lock while sending.
  editableWhilePending?: boolean;
  sendLabel?: string; header?: ReactNode; className?: string;
  editMode?: boolean; onCancel?: () => void;
  // The thread is working: like bb, an empty box turns Send into Stop.
  onStop?: () => void;
  poolFirst?: boolean;
  onHistory?: (direction: 'up' | 'down') => boolean;
  modelPicker?: ExperimentalProviderModelPickerProps;
  permissionPicker?: ExperimentalPermissionModePickerProps;
};

/** A reply box drawn like bb's prompt box: text, attachments, and an action row with Send at the right. */
export function Composer({ label, value, onChange, attachments, onAttachments, projectId, onSend, sendDisabled, pending, actions, onPool, autoFocus, onBlur, editableWhilePending, placeholder = 'Reply…', sendLabel = 'Send', header, className = 'shadow-lift', editMode, onCancel, onStop, poolFirst = false, modelPicker, permissionPicker, onHistory }: Props) {
  const sdk = useSdk(), insertText = useRef<(text: string) => void>(() => {}), picker = useRef<HTMLInputElement>(null), editor = useRef<HTMLDivElement>(null), root = useRef<HTMLFormElement>(null);
  const [dragging, setDragging] = useState(false);
  const [uploading, setUploading] = useState(0), [error, setError] = useState(''), [voiceActive, setVoiceActive] = useState(false), voiceThread = useContext(ComposerThread);
  const [savedPreviews, setSavedPreviews] = useState<Record<string, string>>({}), [viewing, setViewing] = useState<string | null>(null), opened = useRef(new Map<string, string>()), loading = useRef(new Set<string>()), alive = useRef(true);
  const urlOf = (path: string) => previews.get(path) ?? savedPreviews[path];
  const images = attachments.filter(file => file.type === 'localImage'), viewed = images.findIndex(file => file.path === viewing);
  // A chip without a local preview (a draft restored after a reload) reads its image when opened, like a sent one.
  const shown = useRef(attachments);
  const readPreview = (file: Attachment) => {
    if (urlOf(file.path) || loading.current.has(file.path) || !(file.sourceProjectId ?? projectId)) return;
    loading.current.add(file.path);
    void sdk.projects.attachments.read({ projectId: file.sourceProjectId ?? projectId!, path: file.path }).then(image => {
      if (!alive.current || !shown.current.some(f => f.path === file.path)) return;
      const url = URL.createObjectURL(new Blob([new Uint8Array(image.bytes)], { type: image.mimeType })); opened.current.set(file.path, url); setSavedPreviews(old => ({ ...old, [file.path]: url }));
    }).catch(() => {}).finally(() => loading.current.delete(file.path));
  };
  const view = (path: string) => { setViewing(path); const file = images.find(f => f.path === path); if (file) readPreview(file); };
  // Free only removed paths so unchanged attachments keep their previews through edits.
  useEffect(() => {
    const keep = new Set(attachments.map(file => file.path));
    for (const file of shown.current) if (!keep.has(file.path)) dropPreview(file.path);
    shown.current = attachments;
    for (const [path, url] of opened.current) if (!keep.has(path)) { URL.revokeObjectURL(url); opened.current.delete(path); setSavedPreviews(old => { const next = { ...old }; delete next[path]; return next; }); }
    if (editMode) attachments.filter(file => file.type === 'localImage').forEach(readPreview);
  }, [editMode, attachments, projectId, sdk]);
  useEffect(() => { alive.current = true; return () => { alive.current = false; opened.current.forEach(url => URL.revokeObjectURL(url)); opened.current.clear(); shown.current.forEach(file => dropPreview(file.path)); }; }, []);
  async function attach(files: File[]) {
    if (!files.length) return;
    if (!projectId) { setError('Attachments need a thread in a project'); return; }
    if (attachments.length + files.length > 10) { setError('At most 10 attachments'); return; }
    setError(''); setUploading(n => n + files.length);
    for (const file of files) {
      try {
        const uploaded = await uploadAttachment(sdk, projectId, file);
        if (uploaded.type === 'localImage') { dropPreview(uploaded.path); previews.set(uploaded.path, URL.createObjectURL(file)); }
        onAttachments(old => [...old, uploaded]);
      } catch (e) { setError(`${file.name}: ${errorText(e).replace(/^HTTP \d+: /, '')}`); }
      finally { setUploading(n => n - 1); }
    }
  }
  // An attach error is about the last attempt: the next edit or a send clears it.
  useEffect(() => setError(''), [value]);
  const blocked = sendDisabled || pending || uploading > 0 || voiceActive;
  // Sending, even attachments alone with the text unchanged, also clears the attach error.
  const submit = (options?: SendOptions) => { if (!blocked) { setError(''); onSend(options); } };
  const pool = onPool && (() => { setError(''); onPool(); });
  return <form ref={root} data-file-drop data-composer-form className={`group/promptbox relative w-full rounded-xl border border-border bg-background ${className} ${dragging ? 'ring-1 ring-ring' : ''}`} onSubmit={event => event.preventDefault()} onDragOver={event => { if (event.dataTransfer.types.includes('Files')) { event.preventDefault(); event.stopPropagation(); setDragging(true); } }} onDragLeave={event => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDragging(false); }} onDrop={event => { setDragging(false); if (!event.dataTransfer.files.length) return; event.preventDefault(); event.stopPropagation(); void attach(Array.from(event.dataTransfer.files)); }}>
    {header}
    {(attachments.length > 0 || uploading > 0) && <ul aria-label="Attachments" className="flex flex-wrap gap-1.5 px-3.5 pt-3">
      {/* On touch the remove button grows to 40 px (touch.css), so the name keeps clear of it. */}
      {attachments.map(file => <li key={file.path} className="group/file relative flex max-w-[180px] items-center gap-1.5 rounded-lg border border-border-seam bg-surface-recessed py-1 pl-1.5 pr-6 pointer-coarse:pr-11 text-xs">
        {(chip => file.type === 'localImage' ? <button type="button" aria-label={`Open ${file.name}`} className="answers-hit flex min-w-0 cursor-pointer items-center gap-1.5 rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring" onClick={() => view(file.path)}>{chip}</button> : <span className="flex min-w-0 items-center gap-1.5">{chip}</span>)(<>
          {urlOf(file.path) ? <img src={urlOf(file.path)} alt="" className="size-6 shrink-0 rounded object-cover" /> : <Icon name={file.type === 'localImage' ? 'FileAttachment' : 'File'} aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />}
          <span className="truncate" title={file.name}>{file.name}</span>
        </>)}
        <button type="button" aria-label={`Remove ${file.name}`} className="answers-hit absolute right-1 rounded p-0.5 text-muted-foreground hover:bg-state-hover hover:text-foreground" onClick={() => onAttachments(old => old.filter(f => f.path !== file.path))}><Icon name="X" aria-hidden className="size-3" /></button>
      </li>)}
      {uploading > 0 && <li role="status" className="flex items-center rounded-lg border border-dashed border-border-seam px-2 py-1 text-xs text-muted-foreground">Uploading {uploading}…</li>}
    </ul>}
    {viewed >= 0 && <ImageLightbox isOpen imageSrc={urlOf(images[viewed]!.path) ?? null} imageAlt={images[viewed]!.name} title={images[viewed]!.name} hasMultipleImages={images.length > 1} previousDisabled={viewed === 0} nextDisabled={viewed === images.length - 1} onClose={() => setViewing(null)} onPrevious={() => view(images[viewed - 1]!.path)} onNext={() => view(images[viewed + 1]!.path)} />}
    <input ref={picker} type="file" multiple hidden onChange={event => { void attach(Array.from(event.target.files ?? [])); event.target.value = ''; }} />
    <div className="px-3.5 pt-1.5 pb-2">
      <RichEditor onHistory={onHistory} insertRef={insertText} editorRef={editor} menuAnchor={root} label={label} value={value} onChange={onChange} onSend={() => { if (poolFirst && pool && !editMode) { if (!pending && !uploading && !voiceActive) pool(); } else submit(); }} onCancel={editMode ? onCancel : undefined} onPasteFiles={files => void attach(files)} disabled={pending && !editableWhilePending} autoFocus={autoFocus} placeholder={placeholder} onBlur={onBlur} className="block w-full overflow-y-auto bg-transparent py-1.5 px-0 text-sm leading-relaxed outline-none" />
      <div data-composer-toolbar className="relative flex items-center justify-between gap-3">
        {/* bb's picker triggers carry 4px side padding, cramped next to their hover background here. */}
        <div className="flex min-w-0 items-center gap-1">
          <Button type="button" size="icon" variant="ghost" className="-ml-2 size-8 shrink-0 text-muted-foreground hover:bg-transparent hover:text-foreground" aria-label="Attach files" disabled={!projectId || pending} onClick={() => picker.current?.click()}><Icon name="Paperclip" aria-hidden /></Button>
          {(modelPicker || permissionPicker) && <div data-composer-pickers className="flex min-w-0 items-center gap-1 [&>button[aria-haspopup]]:px-2">
            {modelPicker && <ProviderModelPicker {...modelPicker} />}
            {permissionPicker && <PermissionModePicker {...permissionPicker} />}
          </div>}
        </div>
        <div className="flex shrink-0 items-center gap-3">
          <div data-composer-voice className={`h-8 [&>.relative]:h-full [&_.absolute]:bottom-0 [&_.absolute]:right-0 [&:has(button[aria-label='Transcribing_voice_input'])_.h-7]:opacity-[0.08] [&:has(button[aria-label='Transcribing_voice_input'])>[data-voice-transcribing]]:flex ${voiceActive ? 'absolute inset-x-0 top-0 z-10 bg-background' : 'relative w-8'}`}>{/* bb's voice input only spins its stop button while it transcribes; a label left of it says so plainly. */}<span aria-hidden data-voice-transcribing className="pointer-events-none absolute inset-x-0 bottom-0 z-[1] hidden h-8 items-center justify-end pr-11 text-xs text-muted-foreground max-md:pointer-coarse:h-10 max-md:pointer-coarse:pr-[52px]"><span className="animate-pulse">Transcribing…</span></span><VoiceInputTextarea aria-label="Voice input" rows={1} value="" onValueChange={transcript => insertText.current(transcript)} onVoiceInputActiveChange={active => { setVoiceActive(active); if (voiceThread) window.dispatchEvent(new CustomEvent(VOICE_BUSY, { detail: { threadId: voiceThread, active } })); }} disabled={pending && !editableWhilePending} className="absolute h-8 w-full opacity-0 pointer-events-none" tabIndex={-1} /></div>
          <div className="flex items-center gap-1">
        {actions}
        {editMode ? <Button type="button" size="sm" className="ml-1 h-8 px-2" aria-label={sendLabel} disabled={blocked} {...tap(() => submit())}><Icon name="CornerDownLeft" aria-hidden /></Button> : onStop && !value.trim() && !attachments.length && !uploading ? <Button type="button" size="sm" className="size-8 px-0" aria-label="Stop" onClick={onStop}><Icon name="Square" aria-hidden className="size-3.5 fill-current [&_*]:stroke-0" /></Button> : <SendButton label={sendLabel} disabled={blocked} onSend={submit} onPool={pool} poolFirst={poolFirst}><Icon name="ArrowUp" aria-hidden /></SendButton>}
          </div>
        </div>
      </div>
    </div>
    {error && <p role="alert" className="px-4 pb-2 text-xs text-destructive">{error}</p>}
  </form>;
}

// A press that took focus from the editor would close a phone's keyboard first, and the layout jump swallows the tap: one tap must send.
// iOS blurs on the tap itself, past pointerdown, so a touch that ends on the button acts there and cancels the blur and the click.
// Only a tap counts: one finger, kept within a few pixels of where it started, not cancelled, lifted over the enabled button.
const taps = new WeakMap<EventTarget, { id: number; x: number; y: number; starts: number }>(), pressedBy = new WeakMap<EventTarget, string>();
// Every touch start on the page, so a second finger anywhere during a tap rejects it, even one lifted again before the first.
let touchStarts = 0;
if (typeof document !== 'undefined') document.addEventListener('touchstart', () => { touchStarts++; }, { capture: true, passive: true });
const own = (event: TouchEvent<HTMLButtonElement>) => { const start = taps.get(event.currentTarget); return start && { start, touch: Array.from(event.changedTouches).find(touch => touch.identifier === start.id) }; };
const tap = (action: () => void) => ({
  onPointerDown: (event: ReactPointerEvent<HTMLButtonElement>) => { event.preventDefault(); pressedBy.set(event.currentTarget, event.pointerType); },
  onTouchStart: (event: TouchEvent<HTMLButtonElement>) => { const touch = event.touches.length === 1 ? event.changedTouches[0] : undefined; if (touch) taps.set(event.currentTarget, { id: touch.identifier, x: touch.clientX, y: touch.clientY, starts: touchStarts }); else taps.delete(event.currentTarget); },
  onTouchMove: (event: TouchEvent<HTMLButtonElement>) => { const { start, touch } = own(event) ?? {}; if (event.touches.length > 1 || (start && touch && Math.hypot(touch.clientX - start.x, touch.clientY - start.y) > 10)) taps.delete(event.currentTarget); },
  onTouchCancel: (event: TouchEvent<HTMLButtonElement>) => { taps.delete(event.currentTarget); },
  onTouchEnd: (event: TouchEvent<HTMLButtonElement>) => {
    const button = event.currentTarget, { start, touch } = own(event) ?? {}; taps.delete(button);
    if (!start || !touch || start.starts !== touchStarts || event.touches.length > 0 || button.disabled || !button.contains(document.elementFromPoint(touch.clientX, touch.clientY))) return;
    // A cancelled touchend gets no click, so the press is settled here.
    event.preventDefault(); pressedBy.delete(button); action();
  },
  // A touch acts only through touchend, so a click a browser still synthesizes after a rejected touch does nothing; mouse, pen, keyboard
  // and assistive clicks act. The click's own pointerType tells them apart where it is a PointerEvent; elsewhere a click with a
  // detail (not a key press) after a touch pointerdown on this button is that touch's.
  onClick: (event: ReactMouseEvent<HTMLButtonElement>) => {
    const button = event.currentTarget, pressed = pressedBy.get(button), type = (event.nativeEvent as Partial<PointerEvent>).pointerType; pressedBy.delete(button);
    if (type ? type !== 'touch' : event.detail === 0 || pressed !== 'touch') action();
  },
});

/**
 * bb's split send button: the main part queues; the menu steers, saves a draft held in the
 * thread's queue, or schedules. Children are the main part's content (an icon or a label).
 */
// poolFirst: the owner is collecting into a reply pool, so the main button (and Enter) adds to it and Send now moves to the menu.
export function SendButton({ label, disabled, onSend, onPool, poolFirst = false, children, side = 'top', className = 'size-8 px-0' }: { label: string; disabled?: boolean; onSend: (options?: SendOptions) => void; onPool?: () => void; poolFirst?: boolean; children: ReactNode; side?: 'top' | 'bottom'; className?: string }) {
  const pooling = poolFirst && !!onPool;
  const [menu, setMenu] = useState(false), [later, setLater] = useState<string | null>(null), [error, setError] = useState('');
  const close = () => { setMenu(false); setLater(null); setError(''); };
  const box = useRef<HTMLDivElement>(null);
  // A tap on plain content does not move focus on phones, so the blur below alone never closes the menu there.
  useEffect(() => { if (!menu && later === null) return; const outside = (event: PointerEvent) => { if (!box.current?.contains(event.target as Node)) close(); }; document.addEventListener('pointerdown', outside); return () => document.removeEventListener('pointerdown', outside); }, [menu, later !== null]);
  const item = 'flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm hover:bg-state-hover';
  return <div ref={box} className="relative flex shrink-0" onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget as Node)) close(); }} onKeyDown={event => { if (event.key === 'Escape' && menu) { event.stopPropagation(); close(); } }}>
    {pooling ? <Button type="button" size="sm" className={`rounded-r-none ${className}`} aria-label="Add to reply pool" {...tap(() => onPool!())}><Icon name="ListEnd" aria-hidden /></Button>
      : <Button type="button" size="sm" className={`rounded-r-none ${className}`} aria-label={label} disabled={disabled} {...tap(() => onSend())}>{children}</Button>}
    <Button type="button" size="sm" className="h-8 w-6 rounded-l-none border-l border-background/25 px-0" aria-label="More send options" aria-haspopup="menu" aria-expanded={menu} disabled={disabled && !onPool} onClick={() => menu ? close() : setMenu(true)}><Icon name="ChevronDown" aria-hidden className="size-3.5" /></Button>
    {menu && <div role="menu" className={`absolute right-0 z-20 w-56 rounded-lg border border-border bg-background p-1 shadow-lg ${side === 'top' ? 'bottom-full mb-1' : 'top-full mt-1'}`}>
      {later === null ? <>
        {/* Adding to the pool needs no text, so it stays available while sending is blocked. */}
        {pooling && <button type="button" role="menuitem" className={`answers-hit ${item} disabled:pointer-events-none disabled:opacity-50`} disabled={disabled} onClick={() => { close(); onSend(); }}><Icon name="ArrowUp" aria-hidden className="size-4 text-muted-foreground" />Send now</button>}
        <button type="button" role="menuitem" className={`answers-hit ${item} disabled:pointer-events-none disabled:opacity-50`} disabled={disabled} onClick={() => { close(); onSend({ mode: 'steer' }); }}><Icon name="CornerDownRight" aria-hidden className="size-4 text-muted-foreground" />Steer</button>
        <button type="button" role="menuitem" className={`answers-hit ${item} disabled:pointer-events-none disabled:opacity-50`} disabled={disabled} onClick={() => { close(); onSend({ mode: 'draft' }); }}><Icon name="EditFile" aria-hidden className="size-4 text-muted-foreground" />Save draft</button>
        <button type="button" role="menuitem" className={`answers-hit ${item} disabled:pointer-events-none disabled:opacity-50`} disabled={disabled} onClick={() => setLater(nextHour())}><Icon name="TimeSchedule" aria-hidden className="size-4 text-muted-foreground" />Send later…</button>
        {onPool && !pooling && <button type="button" role="menuitem" className={item} onClick={() => { close(); onPool(); }}><Icon name="ListEnd" aria-hidden className="size-4 text-muted-foreground" />Add to reply pool</button>}
      </> : <div className="space-y-2 p-1.5">
        <input type="datetime-local" aria-label="Send at" autoFocus className="w-full rounded-md border border-border-seam bg-transparent px-2 py-1 text-sm" value={later} onChange={event => setLater(event.target.value)} />
        {error && <p role="alert" className="text-xs text-destructive">{error}</p>}
        <div className="flex justify-end gap-1"><Button type="button" size="sm" variant="ghost" className="h-7" onClick={() => setLater(null)}>Back</Button><Button type="button" size="sm" className="h-7" disabled={!later} onClick={() => { const sendAt = new Date(later).getTime(); if (!(sendAt > Date.now())) { setError('Pick a time in the future'); return; } close(); onSend({ mode: 'queue', sendAt }); }}>Schedule</Button></div>
      </div>}
    </div>}
  </div>;
}
