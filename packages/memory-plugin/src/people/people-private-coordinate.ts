export function encodePeopleStorageCoordinate(key: { family: string; id?: string; part?: string }): string {
  return JSON.stringify([key.family, key.id ?? null, key.part ?? null]);
}
