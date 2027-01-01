const MAX_PREVIEW = 1000;
/** Longer than LINE lets a note be; anything past it is refused, not cut. */
const MAX_TEXT = 20_000;
const GROUP_HOME = /^c[0-9a-f]{32}$/;
export const SQUARE_HOME = /^s[A-Za-z0-9]{10,64}$/;
const POST_ID = /^[A-Za-z0-9_-]{1,64}$/;

/** Where a note lives: the group itself (GB) or the OpenChat community (SN). */
export interface NoteTarget {
  homeId: string;
  postId: string;
  /** LINE's own excerpt from the chat notification; not necessarily the whole post. */
  preview?: string;
}

/**
 * A note (記事本) post notification (content type POSTNOTIFICATION). Captures from other clients show
 * group notes as `serviceType: GB` with `…/group/home/posts/post?homeId=c…&postId=…` and OpenChat notes
 * as `serviceType: SN` with `line://square/post?squareMid=s…&postId=…`. Albums and shared VOOM posts
 * use the same content type with other service types; anything not matching exactly is no note.
 */
export function noteTarget(metadata: Record<string, string> | undefined): NoteTarget | undefined {
  const service = metadata?.serviceType;
  if ((service !== "GB" && service !== "SN") || typeof metadata?.postEndUrl !== "string") return undefined;
  let url: URL;
  try {
    url = new URL(metadata.postEndUrl);
  } catch {
    return undefined;
  }
  const route = url.protocol === "line:" ? `${url.host}${url.pathname}`
    : url.protocol === "https:" && url.host === "line.me" && url.pathname.startsWith("/R/") ? url.pathname.slice(3) : undefined;
  const group = service === "GB";
  if (route !== (group ? "group/home/posts/post" : "square/post")) return undefined;
  const homeId = url.searchParams.get(group ? "homeId" : "squareMid");
  const postId = url.searchParams.get("postId");
  if (!homeId || !(group ? GROUP_HOME : SQUARE_HOME).test(homeId) || !postId || !POST_ID.test(postId)) return undefined;
  const preview = typeof metadata.text === "string" ? metadata.text.trim().slice(0, MAX_PREVIEW) : "";
  return { homeId, postId, ...(preview ? { preview } : {}) };
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

/** Throws unless LINE answered `code: 0`; its status code and a short message are kept for the log only. */
function accepted(response: unknown): Record<string, unknown> {
  const root = record(response);
  if (root?.code === 0) return root;
  const detail = root ? ` code=${JSON.stringify(root.code)?.slice(0, 20)} message=${JSON.stringify(String(root.message ?? "").slice(0, 80))}` : "";
  throw new Error(`NOTE_REFUSED${detail}`);
}

/**
 * The text of a note as the note API (`post/get.json`) returns it. The answer is LINE input: it must be
 * the very post asked for, and a note with pictures only has no text (""). Anything else throws.
 */
export function noteText(response: unknown, postId: string): string {
  const result = record(accepted(response).result);
  const post = record(result?.post) ?? record(record(result?.feed)?.post) ?? result;
  const contents = record(post?.contents);
  if (record(post?.postInfo)?.postId !== postId || !contents) throw new Error("NOTE_INVALID_RESPONSE");
  const text = contents.text ?? "";
  if (typeof text !== "string" || text.length > MAX_TEXT) throw new Error("NOTE_INVALID_TEXT");
  return text;
}

/** One post of a note list (`post/list.json`): enough to find the new ones and say who wrote them. */
export interface ListedNote {
  postId: string;
  createdAt: number;
  writerId?: string;
  writerName?: string;
}

const WRITER_ID = /^[A-Za-z0-9_-]{1,66}$/;

/** Posts of a note list; entries without a valid id and creation time are skipped, a list of another shape throws. */
export function listedNotes(response: unknown): ListedNote[] {
  const result = record(accepted(response).result);
  const entries = Array.isArray(result?.posts) ? result.posts
    : Array.isArray(result?.feeds) ? result.feeds.map((feed) => record(feed)?.post) : undefined;
  if (!entries) throw new Error("NOTE_INVALID_LIST");
  return entries.flatMap((entry): ListedNote[] => {
    const post = record(entry);
    const info = record(post?.postInfo);
    const user = record(post?.userInfo);
    const postId = info?.postId;
    const createdAt = Number(info?.createdTime);
    if (typeof postId !== "string" || !POST_ID.test(postId) || !Number.isSafeInteger(createdAt) || createdAt <= 0) return [];
    const writerId = typeof user?.writerMid === "string" && WRITER_ID.test(user.writerMid) ? user.writerMid : undefined;
    const writerName = typeof user?.nickname === "string" && user.nickname.trim() ? user.nickname.trim().slice(0, 100) : undefined;
    return [{ postId, createdAt, ...(writerId ? { writerId } : {}), ...(writerName ? { writerName } : {}) }];
  });
}

/** Why a note could not be read, for the log: this service's own codes as they are, anything else by class name only. */
export function noteFailureReason(error: unknown): string {
  if (error instanceof Error && /^(NOTE_|SESSION_CHANGED|NOT_AUTHENTICATED)/.test(error.message)) return error.message.replace(/[\r\n]/g, " ").slice(0, 200);
  return `LINE_ERROR name=${error instanceof Error ? error.name.slice(0, 40) : typeof error}`;
}

/** The photos a post carries, as this service may fetch them: LINE object ids only, never URLs. */
export interface PostPhoto {
  oid: string;
  width?: number;
  height?: number;
}

const OBJECT_ID = /^[A-Za-z0-9._-]{1,300}$/;
const ALBUM_ID = /^\d{1,24}$/;
/** Photos of one post that are read at most (LINE lets a note carry 20, an album upload a few dozen). */
export const MAX_POST_PHOTOS = 100;

function size(value: unknown): number | undefined {
  const n = Number(value);
  return Number.isSafeInteger(n) && n > 0 && n < 100_000 ? n : undefined;
}

/** An album upload announced in a group (POSTNOTIFICATION with `serviceType: AB`), with LINE's preview of its photos. */
export interface AlbumTarget {
  albumId: string;
  /** Object ids LINE listed in the notification itself (`previewMedias`); not necessarily all of the upload. */
  preview: string[];
}

/**
 * Measured on a real account: `postEndUrl` is `line://group/home/albums/album?albumId=<digits>&homeId=c…`
 * and `previewMedias` a JSON list of `{ svc: "album", sid: "a", mediaOid, mediaType: "I" }`. Only an album of
 * the group the notification came in counts; anything off-shape is no album.
 */
export function albumTarget(metadata: Record<string, string> | undefined, chatId: string): AlbumTarget | undefined {
  if (metadata?.serviceType !== "AB" || typeof metadata.postEndUrl !== "string" || !GROUP_HOME.test(chatId)) return undefined;
  let url: URL;
  try {
    url = new URL(metadata.postEndUrl);
  } catch {
    return undefined;
  }
  const route = url.protocol === "line:" ? `${url.host}${url.pathname}`
    : url.protocol === "https:" && url.host === "line.me" && url.pathname.startsWith("/R/") ? url.pathname.slice(3) : undefined;
  const albumId = url.searchParams.get("albumId");
  if (route !== "group/home/albums/album" || url.searchParams.get("homeId") !== chatId || !albumId || !ALBUM_ID.test(albumId)) return undefined;
  let listed: unknown;
  try {
    listed = JSON.parse(metadata.previewMedias ?? "[]");
  } catch {
    listed = [];
  }
  const preview = (Array.isArray(listed) ? listed : []).flatMap((entry) => {
    const media = record(entry);
    return media?.svc === "album" && media.sid === "a" && media.mediaType === "I" && typeof media.mediaOid === "string" && OBJECT_ID.test(media.mediaOid) ? [media.mediaOid] : [];
  });
  return { albumId, preview: preview.slice(0, MAX_POST_PHOTOS) };
}

/** One page of an album's photo list (Moa `albums/{id}/photos`): still images only, with who added them and when. */
export interface AlbumPage {
  photos: (PostPhoto & { addedBy: string; addedAt: number })[];
  nextCursor?: string;
}

export function albumPage(response: unknown): AlbumPage {
  const result = record(accepted(response).result);
  if (!Array.isArray(result?.photos)) throw new Error("NOTE_INVALID_ALBUM");
  const photos = result.photos.flatMap((entry) => {
    const photo = record(entry);
    const obs = record(photo?.obsResourceId);
    const addedAt = Number(photo?.createTime);
    if (photo?.resourceType !== "IMAGE" || obs?.svc !== "album" || obs.sid !== "a" || typeof obs.oid !== "string" || !OBJECT_ID.test(obs.oid)
      || typeof photo.createUserMid !== "string" || !WRITER_ID.test(photo.createUserMid) || !Number.isSafeInteger(addedAt) || addedAt <= 0) return [];
    const width = size(photo.width), height = size(photo.height);
    return [{ oid: obs.oid, addedBy: photo.createUserMid, addedAt, ...(width ? { width } : {}), ...(height ? { height } : {}) }];
  });
  const more = result.hasMore === true && typeof result.nextCursor === "string" && /^[A-Za-z0-9_.-]{1,200}$/.test(result.nextCursor);
  return { photos, ...(more ? { nextCursor: result.nextCursor as string } : {}) };
}

/** How far from the notification an album photo may have been added to count as part of that upload. */
export const ALBUM_UPLOAD_WINDOW_MS = 5 * 60_000;

/**
 * The photos of the upload a notification announced: added by its sender within a few minutes of it, or listed
 * in the notification's own preview. Order: as LINE lists the album (newest first).
 */
export function albumUpload(pages: AlbumPage[], target: AlbumTarget, senderId: string, createdAt: number): PostPhoto[] {
  const preview = new Set(target.preview);
  const seen = new Set<string>();
  const out: PostPhoto[] = [];
  for (const { oid, addedBy, addedAt, ...rest } of pages.flatMap((page) => page.photos)) {
    if (seen.has(oid) || !(preview.has(oid) || (addedBy === senderId && Math.abs(addedAt - createdAt) <= ALBUM_UPLOAD_WINDOW_MS))) continue;
    seen.add(oid);
    out.push({ oid, ...rest });
  }
  return out.slice(0, MAX_POST_PHOTOS);
}

/**
 * A group note as the note service (`/ext/note/nt/api/v57/post/get.json`) returns it: its text and its photos.
 * Measured on a real account: photos are `contents.media[]` entries with `type: PHOTO`, `serviceName: privnote`,
 * `obsNamespace: post` and an `objectId`; other media (video, stickers) are left out.
 */
export function notePost(response: unknown, postId: string): { text: string; photos: PostPhoto[] } {
  const text = noteText(response, postId);
  const result = record(accepted(response).result);
  const post = record(result?.post) ?? record(record(result?.feed)?.post) ?? result;
  const media = record(post?.contents)?.media;
  const photos = (Array.isArray(media) ? media : []).flatMap((entry) => {
    const item = record(entry);
    if (item?.type !== "PHOTO" || item.serviceName !== "privnote" || item.obsNamespace !== "post" || typeof item.objectId !== "string" || !OBJECT_ID.test(item.objectId)) return [];
    const width = size(item.width), height = size(item.height);
    return [{ oid: item.objectId, ...(width ? { width } : {}), ...(height ? { height } : {}) }];
  });
  return { text, photos: photos.slice(0, MAX_POST_PHOTOS) };
}
