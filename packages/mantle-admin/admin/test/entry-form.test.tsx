import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "@aotter/mantle-ui/kit";
import { PreferencesProvider } from "../src/app/preferences";
import { AdminRouterProvider, createNavigator, guardLeaving, type AdminLocation } from "../src/app/router";
import { ConfirmProvider } from "../src/ui/confirm-dialog";
import { editEntryForm, followEntry, hasEntryInputErrors, isEntryFormDirty, loadEntryForm, reannounceNewer, reportEntryInput, settleEntryForm, type EntryForm } from "../src/features/content/entry-form";
import { EntryEditView, NewerVersionNotice } from "../src/features/content/entry-edit-view";
import { entryEditorQueryOptions } from "../src/lib/queries";
import type { EntryEditorPayload } from "../src/lib/types";

const entry = (version: number, data: Record<string, unknown>) => ({ id: "e1", collection: "posts", version, data });
const edit = (form: EntryForm, data: Record<string, unknown>): EntryForm => ({ ...form, data });

describe("custom input validity and uncommitted drafts (#1847)", () => {
  const loaded = loadEntryForm(entry(3, { title: "Hello", metadata: { items: [{ label: "A" }] } }));

  it("blocks a different dirty field on a reported parse error without changing the last valid JSON", () => {
    const typed = editEntryForm(loaded, { ...loaded.data, title: "Changed" }, undefined);
    const invalid = reportEntryInput(typed, "metadata", { error: "Invalid JSON", dirty: true });
    expect(hasEntryInputErrors(invalid)).toBe(true);
    expect(isEntryFormDirty(invalid)).toBe(true);
    expect(invalid.data.metadata).toEqual(loaded.data.metadata);
    const valid = reportEntryInput(invalid, "metadata", {});
    expect(hasEntryInputErrors(valid)).toBe(false);
    expect(isEntryFormDirty(valid)).toBe(true); // the ordinary title edit still needs saving
  });

  it("distinguishes validity-only errors from dirty-only local drafts and removes only the unmounted field", () => {
    const error = reportEntryInput(loaded, "metadata", { error: "Choose a value" });
    expect(hasEntryInputErrors(error)).toBe(true);
    expect(isEntryFormDirty(error)).toBe(false);
    const pending = reportEntryInput(error, "other", { dirty: true });
    const removed = reportEntryInput(pending, "metadata");
    expect(hasEntryInputErrors(removed)).toBe(false);
    expect(isEntryFormDirty(removed)).toBe(true);
    expect(reportEntryInput(removed, "other").inputs).toEqual({});
    expect(reportEntryInput(loaded, "absent")).toBe(loaded);
  });

  it("keeps local nested/array drafts through re-reads, and resets them on record/latest load", () => {
    const local = reportEntryInput(loaded, "metadata", { error: "Incomplete item", dirty: true });
    expect(followEntry(local, entry(3, loaded.data))).toBe(local);
    const newer = followEntry(local, entry(4, { title: "Remote", metadata: { items: [] } }));
    expect(newer.inputs).toEqual(local.inputs);
    expect(newer.inputRevision).toBe(local.inputRevision);
    const latest = loadEntryForm(entry(4, { title: "Remote", metadata: { items: [] } }), newer);
    expect(latest.inputs).toEqual({});
    expect(latest.inputRevision).toBeGreaterThan(newer.inputRevision);
    expect(isEntryFormDirty(latest)).toBe(false);
    const other = followEntry(local, { ...entry(3, loaded.data), id: "e2" });
    expect(other.inputs).toEqual({});
    expect(other.inputRevision).toBeGreaterThan(local.inputRevision);
    // Even reloading the same server version remounts the input's local-only draft.
    expect(loadEntryForm(loaded.base, local).inputRevision).toBeGreaterThan(local.inputRevision);
  });

  it("keeps a new local draft typed during a save, then clears it explicitly", () => {
    const sent = { ...loaded.data, title: "Sent" };
    const local = reportEntryInput(editEntryForm(loaded, sent, undefined), "metadata", { dirty: true, error: "Unfinished" });
    const saved = settleEntryForm(local, sent, entry(4, sent));
    expect(saved.inputs).toEqual(local.inputs);
    expect(saved.inputRevision).toBe(local.inputRevision);
    expect(saved.base.version).toBe(4);
    expect(isEntryFormDirty(saved)).toBe(true);
    const committed = settleEntryForm(reportEntryInput(saved, "metadata"), sent, entry(4, sent));
    expect(committed.inputs).toEqual({});
    expect(isEntryFormDirty(committed)).toBe(false);
  });
});

describe("the record form against an editor re-read (#1790)", () => {
  const loaded = loadEntryForm(entry(3, { title: "Hello" }));

  it("keeps a dirty form's edit when a re-read brings the same version (related sections or metadata moved)", () => {
    const dirty = edit(loaded, { title: "Hello, edited" });
    const next = followEntry(dirty, entry(3, { title: "Hello" }));
    expect(next.data).toEqual({ title: "Hello, edited" });
    expect(next.base.version).toBe(3);
    expect(next.newer).toBeNull();
    expect(isEntryFormDirty(next)).toBe(true);
  });

  it("keeps a dirty form's edit against a newer version, announces it, and Save keeps the version it was loaded from", () => {
    const dirty = edit(loaded, { title: "Hello, edited" });
    const next = followEntry(dirty, entry(4, { title: "Changed elsewhere" }));
    expect(next.data).toEqual({ title: "Hello, edited" });
    expect(next.newer).toEqual({ version: 4, dismissed: false });
    // dirty still compares against the base the form was loaded from; Save sends its version and meets the CONFLICT
    expect(next.base).toMatchObject({ version: 3, data: { title: "Hello" } });
    expect(isEntryFormDirty(next)).toBe(true);
    // a further re-read of the same newer version keeps a dismissed notice dismissed
    const kept = { ...next, newer: { version: 4, dismissed: true } };
    expect(followEntry(kept, entry(4, { title: "Changed elsewhere" }))).toBe(kept);
    // "Load latest version" discards the edit and adopts the server copy
    const reloaded = loadEntryForm(entry(4, { title: "Changed elsewhere" }));
    expect(reloaded).toMatchObject({ data: { title: "Changed elsewhere" }, base: { version: 4 }, newer: null });
    expect(isEntryFormDirty(reloaded)).toBe(false);
  });

  it("adopts a newer version silently when the form is clean", () => {
    const next = followEntry(loaded, entry(4, { title: "Changed elsewhere" }));
    expect(next).toMatchObject({ data: { title: "Changed elsewhere" }, base: { version: 4 }, newer: null });
  });

  it("takes the server copy after the person's own save, with no notice when the payload is then re-read", () => {
    const saved = entry(4, { title: "Saved by me" });
    const afterSave = loadEntryForm(saved); // syncPayload
    const afterRead = followEntry(afterSave, saved); // the query data it set, then any later re-read
    expect(afterRead).toMatchObject({ data: { title: "Saved by me" }, base: { version: 4 }, newer: null });
    expect(isEntryFormDirty(afterRead)).toBe(false);
  });

  it("shows a dismissed notice again on a CONFLICT, and a newer version than the one dismissed always shows it", () => {
    const dismissed = { ...edit(loaded, { title: "Hello, edited" }), newer: { version: 4, dismissed: true } };
    expect(reannounceNewer(dismissed)?.newer).toEqual({ version: 4, dismissed: false });
    expect(reannounceNewer(loaded)).toBe(loaded);
    // the CONFLICT's re-read of the same version keeps it showing
    const shown = reannounceNewer(dismissed)!;
    expect(followEntry(shown, entry(4, { title: "Changed elsewhere" }))).toBe(shown);
    expect(followEntry(dismissed, entry(5, { title: "Changed again" })).newer).toEqual({ version: 5, dismissed: false });
  });

  it("keeps edits made while the person's own write was in flight, on top of the version it returned", () => {
    const sent = { title: "Hello, edited" };
    const typedMore = edit(loaded, { title: "Hello, edited more" });
    const settled = settleEntryForm(typedMore, sent, entry(4, sent));
    expect(settled).toMatchObject({ data: { title: "Hello, edited more" }, base: { version: 4 }, newer: null });
    expect(isEntryFormDirty(settled)).toBe(true);
    // nothing typed since: the server copy, clean
    expect(settleEntryForm(edit(loaded, sent), sent, entry(4, sent))).toMatchObject({ data: sent, base: { version: 4 } });
    // an unpublish keeps the server's data, so unsaved edits stay and become saveable on the returned draft
    const unpublished = entry(4, { title: "Hello" });
    const kept = settleEntryForm(edit(loaded, sent), unpublished.data, unpublished);
    expect(kept).toMatchObject({ data: sent, base: { version: 4 } });
    expect(isEntryFormDirty(kept)).toBe(true);
  });

  it("adopts a known newer version once the person reverts their edits by hand", () => {
    const newer = entry(4, { title: "Changed elsewhere" });
    const announced = followEntry(edit(loaded, { title: "Hello, edited" }), newer);
    expect(editEntryForm(announced, { title: "Hello" }, newer)).toMatchObject({ data: { title: "Changed elsewhere" }, base: { version: 4 }, newer: null });
    // still dirty: the edit stays on the old base, announced
    expect(editEntryForm(announced, { title: "Hello, more" }, newer)).toMatchObject({ base: { version: 3 }, newer: { version: 4 } });
  });

  it("starts over on another entry rather than carrying edits across", () => {
    const dirty = edit(loaded, { title: "Hello, edited" });
    const other = followEntry(dirty, { ...entry(9, { title: "Other" }), id: "e2" });
    expect(other).toMatchObject({ data: { title: "Other" }, newer: null });
  });

  it("renders the notice with its reload and keep-editing actions", () => {
    const html = renderToStaticMarkup(
      <PreferencesProvider initialLanguage="en"><NewerVersionNotice language="en" version="4" onReload={() => {}} onKeepEditing={() => {}} /></PreferencesProvider>,
    );
    expect(html).toContain('role="status"');
    expect(html).toContain("A newer version (v4) was saved while you were editing.");
    expect(html).toContain("Load latest version");
    expect(html).toContain("Keep editing");
  });

  it("keeps unsaved singleton edits when another writer creates the row",()=>{
    const loaded=loadEntryForm({...entry(0,{}),id:""});
    const form=followEntry(edit(loaded,{title:"mine"}),entry(1,{title:"theirs"}));
    expect(form.data.title).toBe("mine");
    expect(form.newer?.version).toBe(1);
  });
  it("renders an empty singleton without fake metadata or publish controls",()=>{
    const client=new QueryClient();
    client.setQueryData(["me"],{admin:true});
    client.setQueryData(entryEditorQueryOptions("posts",null).queryKey,{
      entry:{...entry(0,{}),id:"",status:"draft",locale:null},
      collection:{name:"posts",title:"Home settings",singleton:true,lifecycle:"publishing",schema:{type:"object",properties:{title:{type:"string"}}}},
      related:[],parentEntryId:null,
    });
    const html=renderToStaticMarkup(
      <PreferencesProvider initialLanguage="en"><QueryClientProvider client={client}><TooltipProvider><AdminRouterProvider><ConfirmProvider>
        <EntryEditView collectionName="posts" entryId={null}/>
      </ConfirmProvider></AdminRouterProvider></TooltipProvider></QueryClientProvider></PreferencesProvider>,
    );
    expect(html).toContain("Home settings");
    expect(html).toContain("Save");
    expect(html).not.toContain("v0");
    expect(html).not.toContain("Publish");
  });
  it("renders the form from a cached payload on the first render, without the notice", () => {
    const client = new QueryClient();
    const payload = {
      entry: { ...entry(3, { title: "Hello" }), status: "draft", locale: null },
      collection: { name: "posts", lifecycle: "publishing", schema: { type: "object", properties: { title: { type: "string" } } } },
      related: [],
      parentEntryId: null,
    } as unknown as EntryEditorPayload;
    client.setQueryData(entryEditorQueryOptions("posts", "e1").queryKey, payload);
    const html = renderToStaticMarkup(
      <PreferencesProvider initialLanguage="en"><QueryClientProvider client={client}><TooltipProvider><AdminRouterProvider><ConfirmProvider>
        <EntryEditView collectionName="posts" entryId="e1" />
      </ConfirmProvider></AdminRouterProvider></TooltipProvider></QueryClientProvider></PreferencesProvider>,
    );
    expect(html).toContain("Hello");
    expect(html).toContain("v3");
    expect(html).not.toContain("was saved while you were editing");
  });
});

describe("a publishing parent with folded children (#1846)", () => {
  function parentForm(related = true, readOnly = true, required = true) {
    const client = new QueryClient();
    client.setQueryData(["me"], { admin: true });
    client.setQueryData(entryEditorQueryOptions("posts", "e1").queryKey, {
      entry: { ...entry(3, { slug: "hello", current_revision: null }), status: "draft", locale: null },
      collection: { name: "posts", title: "Posts", lifecycle: "publishing", schema: {
        type: "object", required: required ? ["slug", "current_revision"] : [],
        properties: { slug: { type: "string" }, current_revision: { type: "string", title: "Live edition", readOnly } },
      } },
      related: related ? [{
        collection: { name: "post_revisions", title: "Post revisions", lifecycle: "operational", parent: { collection: "posts", parentField: "id", childField: "post" } },
        relationship: { kind: "field", childField: "post", parentField: "id", parentValue: "e1" }, entries: [],
      }] : [], parentEntryId: null,
    } as unknown as EntryEditorPayload);
    return renderToStaticMarkup(
      <PreferencesProvider initialLanguage="en"><QueryClientProvider client={client}><TooltipProvider><AdminRouterProvider><ConfirmProvider>
        <EntryEditView collectionName="posts" entryId="e1" />
      </ConfirmProvider></AdminRouterProvider></TooltipProvider></QueryClientProvider></PreferencesProvider>,
    );
  }
  it("links the new parent's form to its named workspace and folded children", () => {
    const html = parentForm();
    expect(html).toContain('href="/admin/c/posts/e1?child=post_revisions"');
    expect(html).toContain("Open Post revisions");
    expect(html).toContain("Posts workspace");
    expect(html).not.toContain("Back to Posts");
  });
  it("names a missing publish requirement and explains its read-only operation path", () => {
    const html = parentForm();
    expect(html).toContain("Required fields missing: Live edition.");
    expect(html).toContain("Read-only fields are set through an operation or a related record.");
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*title="Required fields missing: Live edition\."/);
  });
  it("keeps ordinary collection navigation without children and skips operation advice for writable fields", () => {
    const html = parentForm(false, false);
    expect(html).toContain('href="/admin/c/posts"');
    expect(html).toContain("Back to Posts");
    expect(html).not.toContain("workspace");
    expect(html).not.toContain("Read-only fields are set");
  });
  it("omits missing-field guidance once every requirement is present", () => {
    expect(parentForm(true, true, false)).not.toContain("Required fields missing:");
  });
});

/** A browser history, enough for the navigator: a traversal moves at once and reports the pop, as a `popstate` would. */
function fakeBrowser(start: string) {
  const stack: { url: string; state: unknown }[] = [{ url: start, state: null }];
  let index = 0;
  const url = () => new URL(stack[index]!.url, "https://site.test");
  const browser = {
    onPop: () => {},
    location: { get href() { return url().href; }, get pathname() { return url().pathname; }, get search() { return url().search; }, get hash() { return url().hash; } },
    history: {
      get state() { return stack[index]!.state; },
      pushState: (state: unknown, _title: string, next: string) => { stack.splice(++index, stack.length, { url: next, state }); },
      replaceState: (state: unknown, _title: string, next?: string) => { stack[index] = { url: next ?? stack[index]!.url, state }; },
      go: (delta: number) => { index += delta; browser.onPop(); },
      back: () => browser.history.go(-1),
      forward: () => browser.history.go(1),
    },
    /** A same-page `#hash` link the browser follows itself: a new entry with no state. */
    hash: (hash: string) => { const next = `${url().pathname}${url().search}${hash}`; stack.splice(++index, stack.length, { url: next, state: null }); browser.onPop(); },
    get path() { return stack[index]!.url; },
    get urls() { return stack.map((entry) => entry.url); },
  };
  return browser;
}

describe("leaving a record form with unsaved changes (#1792)", () => {
  const setup = (start = "/admin/c/posts/e1") => {
    const browser = fakeBrowser(start);
    const shown: AdminLocation[] = [];
    const navigator = createNavigator(browser as unknown as Window, (location) => shown.push(location));
    browser.onPop = navigator.popped;
    navigator.start();
    const win = new EventTarget();
    return { browser, shown, navigator, win };
  };
  const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
  const beforeUnload = (win: EventTarget) => { const event = new Event("beforeunload", { cancelable: true }); win.dispatchEvent(event); return event.defaultPrevented; };
  const guard = (setup: { navigator: ReturnType<typeof createNavigator>; win: EventTarget }, ask: () => Promise<boolean>) => guardLeaving(setup.win as unknown as Window, setup.navigator.block, ask);

  it("is active only while the form is dirty, and Save or Load latest version clears it", () => {
    const loaded = loadEntryForm(entry(3, { title: "Hello" }));
    const dirty = editEntryForm(loaded, { title: "Hello, edited" }, undefined);
    expect([isEntryFormDirty(loaded), isEntryFormDirty(dirty)]).toEqual([false, true]);
    // Save: the server copy of what was sent; Load latest version: the newer server copy
    expect(isEntryFormDirty(settleEntryForm(dirty, dirty.data, entry(4, dirty.data)))).toBe(false);
    expect(isEntryFormDirty(loadEntryForm(entry(4, { title: "Changed elsewhere" })))).toBe(false);
  });

  it("navigates freely without a guard, and the browser's prompt shows only while one is held", async () => {
    const page = setup();
    const { browser, shown, navigator, win } = page;
    expect(await navigator.navigate("/admin/c/posts")).toBe(true);
    expect(browser.path).toBe("/admin/c/posts");
    expect(shown).toEqual([{ pathname: "/admin/c/posts", search: "" }]);
    expect(beforeUnload(win)).toBe(false);
    const release = guard(page, async () => false);
    expect(beforeUnload(win)).toBe(true);
    release();
    expect(beforeUnload(win)).toBe(false);
    const ask = vi.fn(async () => true);
    guard(page, ask)();
    await navigator.navigate("/admin");
    expect(ask).not.toHaveBeenCalled();
    expect(browser.path).toBe("/admin");
  });

  it("asks before Admin's own navigation: staying keeps the page, confirming proceeds", async () => {
    const page = setup();
    const { browser, shown, navigator } = page;
    const answers = [false, true];
    const ask = vi.fn(async () => answers.shift()!);
    const release = guard(page, ask);
    expect(await navigator.navigate("/admin/c/posts")).toBe(false);
    expect(ask).toHaveBeenCalledTimes(1);
    expect(browser.path).toBe("/admin/c/posts/e1");
    expect(shown).toEqual([]);
    expect(await navigator.navigate("/admin/c/posts")).toBe(true);
    expect(browser.path).toBe("/admin/c/posts");
    expect(shown).toEqual([{ pathname: "/admin/c/posts", search: "" }]);
    // the same page, or another hash of it, is not leaving
    await navigator.navigate("/admin/c/posts#content");
    expect(ask).toHaveBeenCalledTimes(2);
    release();
  });

  it("lets a hash change through, and Back across it", async () => {
    const page = setup();
    const ask = vi.fn(async () => false);
    guard(page, ask);
    page.browser.hash("#content");
    page.browser.history.back();
    await tick();
    expect(ask).not.toHaveBeenCalled();
    expect(page.browser.path).toBe("/admin/c/posts/e1");
  });

  it("undoes a cancelled Back or Forward with the history intact, and confirming lands on the chosen entry", async () => {
    const page = setup("/admin/a");
    const { browser, navigator } = page;
    await navigator.navigate("/admin/c/posts/e1");
    await navigator.navigate("/admin/c");
    browser.history.back(); // on the record form, with /admin/c ahead
    expect(browser.urls).toEqual(["/admin/a", "/admin/c/posts/e1", "/admin/c"]);
    let answer = false;
    const ask = vi.fn(async () => answer);
    guard(page, ask);
    page.shown.length = 0;
    for (const move of [() => browser.history.forward(), () => browser.history.back()]) {
      move();
      await tick();
      expect(browser.urls).toEqual(["/admin/a", "/admin/c/posts/e1", "/admin/c"]);
      expect(browser.path).toBe("/admin/c/posts/e1");
    }
    expect(ask).toHaveBeenCalledTimes(2);
    expect(page.shown).toEqual([]);
    answer = true;
    browser.history.forward();
    await tick();
    expect(browser.path).toBe("/admin/c");
    expect(browser.urls).toEqual(["/admin/a", "/admin/c/posts/e1", "/admin/c"]);
    expect(page.shown).toEqual([{ pathname: "/admin/c", search: "" }]);
  });

  it("lets only the latest of two moves act when the first is still asking", async () => {
    const page = setup("/admin/a");
    const { browser, navigator } = page;
    await navigator.navigate("/admin/c/posts/e1");
    const answers: ((leave: boolean) => void)[] = [];
    guard(page, () => new Promise((resolve) => answers.push(resolve)));
    const first = navigator.navigate("/admin/x");
    const second = navigator.navigate("/admin/y");
    answers[1]!(true);
    answers[0]!(true);
    expect(await second).toBe(true);
    expect(await first).toBe(false);
    expect(browser.path).toBe("/admin/y");
  });
});
