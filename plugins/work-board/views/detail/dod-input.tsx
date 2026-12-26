export function validDodItems(items: string[]): boolean {
  return items.length >= 1 && items.length <= 10 && items.every(item => !!item.trim() && !/[\r\n]/.test(item) && new TextEncoder().encode(item.trim()).length <= 512);
}
