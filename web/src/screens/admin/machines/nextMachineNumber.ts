/** All issued machines must be included, including retired ones. */
export function nextMachineNumber(machineNumbers: Iterable<string>): string {
  const used = new Set<number>();
  for (const value of machineNumbers) {
    if (!/^\d+$/.test(value)) continue;
    const number = Number(value);
    if (Number.isSafeInteger(number) && number > 0) used.add(number);
  }

  let next = 1;
  while (used.has(next)) next += 1;
  return String(next);
}
