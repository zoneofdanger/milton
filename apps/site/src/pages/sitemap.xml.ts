import type { APIRoute } from "astro";

/** Every public, indexable page on www.meetmilton.com (canonical, unslashed
 * except `/`). Excludes noindex pages (`/404`, `/demo`, `/lab`). */
const INDEXABLE_PATHS = [
  "/",
  "/about",
  "/for-agents",
  "/pricing",
  "/privacy",
  "/research",
  "/setup",
  "/support",
  "/terms",
  "/tools",
  "/write-like-me",
] as const;

export const GET: APIRoute = ({ site }) => {
  const origin = site ?? new URL("https://www.meetmilton.com");
  const urls = INDEXABLE_PATHS.map(
    (path) => `  <url><loc>${new URL(path, origin).href}</loc></url>`,
  ).join("\n");
  const body = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${urls}
</urlset>
`;
  return new Response(body, {
    headers: { "Content-Type": "application/xml; charset=utf-8" },
  });
};
