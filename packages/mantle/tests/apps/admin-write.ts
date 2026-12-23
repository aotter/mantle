/** One Admin generic write as its routes send it: a Schema binding's Store, without the routes' own validation. */
export async function entryWrite(
  schema: any,
  db: unknown,
  caller: unknown,
  verb: "create" | "patch" | "remove",
  data: object,
  id?: unknown,
  lock?: unknown,
): Promise<any> {
  const store = await schema.store(db, caller);
  return verb === "create"
    ? store.insert(data)
    : verb === "patch"
      ? store.update(id, data, { lock })
      : store.delete(id, { lock });
}
