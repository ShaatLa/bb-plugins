export function validDodItems(items: string[]): boolean {
  return items.length >= 1 && items.length <= 10 && items.every(item => !!item.trim() && !/[\r\n]/.test(item) && new TextEncoder().encode(item.trim()).length <= 512);
}

export function DodItemsInput({ items, onChange }: { items: string[]; onChange: (items: string[]) => void }) {
  return <fieldset className="space-y-2 text-sm [&_input]:rounded [&_input]:border [&_input]:border-input [&_input]:px-2 [&_input]:py-1 [&_button]:rounded [&_button]:px-2 [&_button]:py-1 [&_button]:hover:bg-state-hover [&_button:disabled]:opacity-50"><legend>Definition of done</legend>
    {items.map((item, index) => <div key={index} className="flex gap-2"><input aria-label={`Item ${index + 1}`} value={item} onChange={event => onChange(items.map((value, i) => i === index ? event.target.value : value))} /><button type="button" disabled={items.length === 1} onClick={() => onChange(items.filter((_, i) => i !== index))}>Remove</button></div>)}
    <button type="button" disabled={items.length >= 10} onClick={() => onChange([...items, ""])}>Add item</button>
  </fieldset>;
}
