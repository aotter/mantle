/** Site, media and identity routes inside Admin's shared session/origin gate. */
import { json, type Context, type Options, type Route, type IdentityMethods } from "./index.js";
import { ContractError } from "@aotter/mantle/contracts";
import { roleName } from "@aotter/mantle/internal/user-fields";
import { mediaError, mediaItem } from "@aotter/mantle/media";
import type { MantleSite } from "@aotter/mantle/site";
const settings = ({ brand, title, description, theme, logo, shareImage }: Awaited<ReturnType<MantleSite["read"]>>) => ({
  brand,
  title,
  description,
  theme,
  logo,
  shareImage,
});
const adminInfo = ({
  id,
  email,
  name,
  role,
  githubLogin,
  emailVerified,
  createdAt,
}: Awaited<ReturnType<IdentityMethods["listUsers"]>>[number]) => ({
  id,
  email,
  name,
  role,
  githubLogin,
  emailVerified,
  createdAt,
});
const memberInfo = ({
  id,
  email,
  name,
  role,
  emailVerified,
  createdAt,
}: Awaited<ReturnType<IdentityMethods["listMembers"]>>["items"][number]) => ({
  id,
  email,
  name,
  role,
  emailVerified,
  createdAt,
});
export function siteRoutes<Env, Database>(options: Options<Env, Database>): Route<Env, Database>[] {
  const site = ({ db, caller }: Context<Env, Database>) => {
    if (!options.site) throw mediaError("SITE_NOT_CONFIGURED", "Site settings are not configured.", "admin");
    return options.site(db, caller);
  };
  const media = (context: Context<Env, Database>) => {
    if (!options.site || !options.media) throw mediaError("MEDIA_NOT_CONFIGURED", "Media is not configured.", "admin");
    return site(context).media(options.media);
  };
  const identity = async <K extends Exclude<keyof IdentityMethods, "adminRoles">>(
    context: Context<Env, Database>,
    key: K,
  ): Promise<{ run: IdentityMethods[K]; directory: Partial<IdentityMethods> }> => {
    if ((await import("@aotter/mantle/host-caller")).isHostCaller(context.caller))
      throw new ContractError("AUTH_DENIED", "Host callers cannot manage members.", "admin");
    const directory = await options.identity?.directory?.(context),
      method = directory?.[key];
    if (!method)
      throw new ContractError("IDENTITY_NOT_CONFIGURED", "This identity operation is not configured.", "admin", {
        status: 501,
      });
    return { run: method.bind(directory) as IdentityMethods[K], directory };
  };
  const target = (name: "settings" | "media" | "identity", action: "read" | "create" | "update" | "delete") => () => ({
    kind: "site" as const,
    name,
    action,
  });
  return [
    {
      method: "GET",
      path: "/site-settings",
      target: target("settings", "read"),
      run: async c => settings(await site(c).read()),
    },
    {
      method: "PATCH",
      path: "/site-settings",
      target: target("settings", "update"),
      run: async c => {
        const canRead = await (c.authorize?.({ kind: "site", name: "settings", action: "read" }) ?? true);
        const updated = await site(c).updateSettings(await json(c));
        return canRead ? settings(updated) : { ok: true };
      },
    },
    {
      method: "POST",
      path: "/media/uploads",
      target: target("media", "create"),
      run: async c => {
        const m = media(c);
        return m.createUpload(await json(c));
      },
    },
    {
      method: "POST",
      path: "/media/uploads/{groupId}/commit",
      target: target("media", "create"),
      run: async c => {
        // committing an id that is already committed returns that asset: a caller who may not read media gets only its id
        const canRead = await (c.authorize?.({ kind: "site", name: "media", action: "read" }) ?? true);
        const committed = await media(c).commitUpload(c.params.groupId!, await json(c));
        return canRead ? committed : { id: committed.id };
      },
    },
    {
      method: "GET",
      path: "/media",
      target: target("media", "read"),
      run: async c => {
        const m = media(c),
          q = c.url.searchParams,
          raw = q.get("limit"),
          search = q.get("search")?.trim();
        if (search?.includes("\0"))
          throw new ContractError("INPUT_VALIDATION_FAILED", "Search must not contain NUL.", "admin");
        const result = await m.list({
          ...(raw ? { limit: Number(raw) } : {}),
          ...(q.get("cursor") ? { cursor: q.get("cursor")! } : {}),
          ...(search ? { search } : {}),
        });
        return { items: result.rows.map(mediaItem), next_cursor: result.nextCursor ?? null };
      },
    },
    {
      method: "GET",
      path: "/media/{id}",
      target: target("media", "read"),
      run: async c => mediaItem(await media(c).get(c.params.id!)),
    },
    {
      method: "PATCH",
      path: "/media/{id}",
      target: target("media", "update"),
      run: async c => {
        const canRead = await (c.authorize?.({ kind: "site", name: "media", action: "read" }) ?? true);
        const updated = await media(c).update(c.params.id!, await json(c));
        return canRead ? mediaItem(updated) : { id: updated.id };
      },
    },
    {
      method: "DELETE",
      path: "/media/{id}",
      target: target("media", "delete"),
      run: c => media(c).delete(c.params.id!),
    },
    {
      method: "GET",
      path: "/admin",
      target: target("identity", "read"),
      run: async c => {
        const { run: list, directory } = await identity(c, "listUsers");
        return {
          users: (await list()).map(adminInfo),
          adminRoles: directory.adminRoles ?? ["admin"],
        };
      },
    },
    {
      method: "GET",
      path: "/members",
      target: target("identity", "read"),
      run: async c => {
        const { run: list, directory } = await identity(c, "listMembers"),
          q = c.url.searchParams,
          limit = Number(q.get("limit") ?? 50),
          search = q.get("search")?.trim() ?? "",
          cursor = q.get("cursor") || undefined,
          direction = q.get("cursor_direction") ?? "forward";
        if (
          !Number.isInteger(limit) ||
          limit < 1 ||
          limit > 100 ||
          search.length > 200 ||
          search.includes("\0") ||
          !["forward", "backward"].includes(direction)
        )
          throw new ContractError("INPUT_VALIDATION_FAILED", "Invalid member page options.", "admin");
        const result = await list({ limit, search, cursor, cursorDirection: direction as "forward" | "backward" });
        return {
          items: result.items.map(memberInfo),
          adminRoles: directory.adminRoles ?? ["admin"],
          previous_cursor: result.previousCursor,
          next_cursor: result.nextCursor,
        };
      },
    },
    {
      method: "PATCH",
      path: "/admin/{id}/role",
      target: target("identity", "update"),
      run: async c => {
        const id = c.params.id!,
          { run: set } = await identity(c, "setUserRole"),
          { role } = await json(c);
        if (role !== null && (typeof role !== "string" || !roleName.test(role)))
          throw new ContractError("INPUT_VALIDATION_FAILED", "Role must be a role name or null.", "admin");
        if (!(await set(id, role as string | null))) throw new ContractError("NOT_FOUND", "No such user.", "admin");
        return { ok: true };
      },
    },
    {
      method: "POST",
      path: "/admin/invitations",
      target: target("identity", "create"),
      run: async c => {
        const { run: invite } = await identity(c, "inviteUser"),
          input = await json(c),
          email = typeof input.email === "string" ? input.email.trim().toLowerCase() : "";
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || typeof input.role !== "string" || !roleName.test(input.role))
          throw new ContractError(
            "INPUT_VALIDATION_FAILED",
            "An invitation needs an email and the admin role.",
            "admin",
          );
        const result = await invite(email, input.role as string);
        const send = options.identity?.roles?.sendAdminInvitation;
        await send?.(email, input.role as string);
        return { ok: true, userId: result.id, emailSent: !!send };
      },
    },
    {
      method: "DELETE",
      path: "/admin/invitations/{id}",
      target: target("identity", "delete"),
      run: async c => {
        const id = c.params.id!,
          { run: revoke } = await identity(c, "revokeInvite");
        if (!(await revoke(id)))
          throw new ContractError("CONFLICT", "Only an invitation nobody has signed in to can be revoked.", "admin");
        return { ok: true };
      },
    },
  ];
}
