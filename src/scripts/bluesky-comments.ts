/**
 * Renders a Bluesky thread's replies into <BlueskyComments />. Loaded with a
 * dynamic import from that component, so only posts with a thread download it.
 */
interface BskyAuthor {
  did: string;
  handle: string;
  displayName?: string;
  avatar?: string;
}
interface BskyFacetFeature {
  $type:
    | 'app.bsky.richtext.facet#link'
    | 'app.bsky.richtext.facet#mention'
    | 'app.bsky.richtext.facet#tag';
  uri?: string;
  did?: string;
  tag?: string;
}
interface BskyFacet {
  index: { byteStart: number; byteEnd: number };
  features: BskyFacetFeature[];
}
interface BskyPostRecord {
  text?: string;
  createdAt?: string;
  facets?: BskyFacet[];
}
interface BskyPost {
  uri: string;
  cid: string;
  author: BskyAuthor;
  record: BskyPostRecord;
  likeCount?: number;
  repostCount?: number;
  replyCount?: number;
}
interface BskyThreadView {
  post: BskyPost;
  replies?: BskyThreadView[];
}
interface BskyThreadResponse {
  thread: BskyThreadView | { notFound: true } | { blocked: true };
}

const APPVIEW = 'https://public.api.bsky.app';
const MAX_NESTED_DEPTH = 4;
const RETRY_DELAY_MS = 1000;

/** Parse a Bluesky web URL into the AT URI we need for getPostThread. */
const parseThreadUrl = (url: string): { handle: string; rkey: string } | null => {
  try {
    const u = new URL(url);
    const match = u.pathname.match(/^\/profile\/([^/]+)\/post\/([^/]+)\/?$/);
    if (!match) return null;
    return { handle: match[1], rkey: match[2] };
  } catch {
    return null;
  }
};

/** Fetch with a single retry — masks transient AppView 429/5xx blips. */
const fetchWithRetry = async (url: string): Promise<Response> => {
  try {
    const res = await fetch(url);
    if (res.ok) return res;
    if (res.status < 500 && res.status !== 429) {
      throw new Error(`${url}: ${res.status}`);
    }
    // 429 or 5xx — back off once then retry.
  } catch {
    // Network failure — retry once.
  }
  await new Promise((r) => setTimeout(r, RETRY_DELAY_MS));
  const retry = await fetch(url);
  if (!retry.ok) throw new Error(`${url}: ${retry.status}`);
  return retry;
};

const resolveDid = async (handle: string): Promise<string> => {
  const res = await fetchWithRetry(
    `${APPVIEW}/xrpc/com.atproto.identity.resolveHandle?handle=${encodeURIComponent(handle)}`,
  );
  const data = (await res.json()) as { did: string };
  return data.did;
};

const fetchThread = async (atUri: string): Promise<BskyThreadResponse> => {
  const res = await fetchWithRetry(
    `${APPVIEW}/xrpc/app.bsky.feed.getPostThread?uri=${encodeURIComponent(atUri)}&depth=10`,
  );
  return (await res.json()) as BskyThreadResponse;
};

/**
 * Split post text into segments along facet boundaries.
 * Bluesky facet offsets are UTF-8 byte indices — slicing the JS string directly
 * is wrong whenever the text contains multi-byte characters (emoji, accents, CJK).
 */
const segmentText = (
  text: string,
  facets: BskyFacet[] = [],
): Array<{ text: string; feature?: BskyFacetFeature }> => {
  if (!facets.length) return [{ text }];
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  const bytes = encoder.encode(text);
  const sorted = facets.toSorted((a, b) => a.index.byteStart - b.index.byteStart);
  const segments: Array<{ text: string; feature?: BskyFacetFeature }> = [];
  let cursor = 0;
  for (const facet of sorted) {
    const { byteStart, byteEnd } = facet.index;
    // Skip malformed or overlapping facets rather than throw.
    if (byteEnd <= byteStart || byteStart < cursor || byteEnd > bytes.length) continue;
    if (byteStart > cursor) {
      segments.push({ text: decoder.decode(bytes.slice(cursor, byteStart)) });
    }
    segments.push({
      text: decoder.decode(bytes.slice(byteStart, byteEnd)),
      feature: facet.features[0],
    });
    cursor = byteEnd;
  }
  if (cursor < bytes.length) {
    segments.push({ text: decoder.decode(bytes.slice(cursor)) });
  }
  return segments;
};

/** Append a plain-text segment, preserving `\n` as <br>. Uses textContent — safe. */
const appendPlainText = (target: HTMLElement, value: string) => {
  const lines = value.split('\n');
  lines.forEach((line, i) => {
    if (line) target.appendChild(document.createTextNode(line));
    if (i < lines.length - 1) target.appendChild(document.createElement('br'));
  });
};

/** Render post text + facets into `target` as real DOM nodes (no innerHTML). */
const renderFacetedText = (target: HTMLElement, text: string, facets?: BskyFacet[]) => {
  target.replaceChildren();
  for (const segment of segmentText(text, facets)) {
    const feature = segment.feature;
    if (!feature) {
      appendPlainText(target, segment.text);
      continue;
    }
    const anchor = document.createElement('a');
    anchor.target = '_blank';
    anchor.textContent = segment.text;
    if (feature.$type === 'app.bsky.richtext.facet#link' && feature.uri) {
      anchor.href = feature.uri;
      anchor.rel = 'noopener noreferrer nofollow';
    } else if (feature.$type === 'app.bsky.richtext.facet#mention' && feature.did) {
      anchor.href = `https://bsky.app/profile/${feature.did}`;
      anchor.rel = 'noopener noreferrer';
    } else if (feature.$type === 'app.bsky.richtext.facet#tag' && feature.tag) {
      anchor.href = `https://bsky.app/hashtag/${encodeURIComponent(feature.tag)}`;
      anchor.rel = 'noopener noreferrer';
    } else {
      // Unknown feature — fall back to plain text.
      appendPlainText(target, segment.text);
      continue;
    }
    target.appendChild(anchor);
  }
};

const renderReply = (
  template: HTMLTemplateElement,
  reply: BskyThreadView,
  depth: number,
): HTMLElement | null => {
  const { post } = reply;
  if (!post?.author || !post.record) return null;
  const fragment = template.content.cloneNode(true) as DocumentFragment;
  const item = fragment.querySelector('.bsky-comments__item') as HTMLElement;
  if (depth > 0) {
    item.classList.add('bsky-comments__item--nested');
    item.style.setProperty('--depth', String(Math.min(depth, MAX_NESTED_DEPTH)));
  }
  const avatarLink = fragment.querySelector('.bsky-comments__avatar-link') as HTMLAnchorElement;
  const avatar = fragment.querySelector('.bsky-comments__avatar') as HTMLImageElement;
  const nameLink = fragment.querySelector('.bsky-comments__author-name') as HTMLAnchorElement;
  const handleLink = fragment.querySelector('.bsky-comments__author-handle') as HTMLAnchorElement;
  const timeLink = fragment.querySelector('.bsky-comments__time-link') as HTMLAnchorElement;
  const time = fragment.querySelector('.bsky-comments__time') as HTMLTimeElement;
  const text = fragment.querySelector('.bsky-comments__text') as HTMLElement;
  const likes = fragment.querySelector('[data-likes]') as HTMLElement;
  const reposts = fragment.querySelector('[data-reposts]') as HTMLElement;
  const replies = fragment.querySelector('[data-replies]') as HTMLElement;

  const profileUrl = `https://bsky.app/profile/${post.author.handle}`;
  const rkey = post.uri.split('/').pop();
  const postUrl = `${profileUrl}/post/${rkey}`;

  avatarLink.href = profileUrl;
  if (post.author.avatar) avatar.src = post.author.avatar;
  avatar.alt = post.author.displayName ?? post.author.handle;
  nameLink.href = profileUrl;
  nameLink.textContent = post.author.displayName ?? post.author.handle;
  handleLink.href = profileUrl;
  handleLink.textContent = `@${post.author.handle}`;
  timeLink.href = postUrl;
  timeLink.setAttribute('aria-label', `View reply on Bluesky`);
  if (post.record.createdAt) {
    time.dateTime = post.record.createdAt;
    time.textContent = new Date(post.record.createdAt).toLocaleDateString('en-US', {
      year: 'numeric',
      month: 'short',
      day: 'numeric',
    });
  }
  if (post.record.text) {
    renderFacetedText(text, post.record.text, post.record.facets);
  }
  likes.textContent = `♥ ${post.likeCount ?? 0}`;
  reposts.textContent = `↻ ${post.repostCount ?? 0}`;
  replies.textContent = `💬 ${post.replyCount ?? 0}`;

  return item;
};

/** Walk the thread tree depth-first, flattening into rendered elements. */
const renderTree = (
  template: HTMLTemplateElement,
  replies: BskyThreadView[],
  depth: number,
  out: HTMLElement[],
) => {
  for (const reply of replies) {
    const el = renderReply(template, reply, depth);
    if (el) out.push(el);
    if (reply.replies?.length) {
      renderTree(template, reply.replies, depth + 1, out);
    }
  }
};

export const loadComments = async (root: HTMLElement) => {
  const threadUrl = root.dataset.threadUrl;
  if (!threadUrl) return;

  const status = root.querySelector<HTMLElement>('[data-status]')!;
  const list = root.querySelector<HTMLElement>('[data-list]')!;
  const template = root.querySelector<HTMLTemplateElement>('[data-template]')!;

  try {
    const parsed = parseThreadUrl(threadUrl);
    if (!parsed) throw new Error('Invalid Bluesky thread URL');
    const did = await resolveDid(parsed.handle);
    const atUri = `at://${did}/app.bsky.feed.post/${parsed.rkey}`;
    const data = await fetchThread(atUri);
    const thread = data.thread;
    if (!('post' in thread)) {
      status.textContent = 'Thread is unavailable.';
      return;
    }
    const replies = thread.replies ?? [];
    if (replies.length === 0) {
      status.textContent = 'No replies yet — be the first to comment on Bluesky.';
      return;
    }
    const items: HTMLElement[] = [];
    renderTree(template, replies, 0, items);
    for (const el of items) list.appendChild(el);
    status.hidden = true;
    list.hidden = false;
  } catch (err) {
    // oxlint-disable-next-line no-console
    if (import.meta.env.DEV) console.error('[BlueskyComments]', err);
    status.textContent = 'Could not load comments.';
  }
};
