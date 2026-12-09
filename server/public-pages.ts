import type { Express } from "express";

export const cleanPublicPageFiles: Record<string, string> = {
  "/results": "results.html",
  "/results/glass-and-door-pro": "results-glass-and-door-pro.html",
  "/results/carolina-custom-automation": "results-carolina-custom-automation.html",
  "/website-design": "website-design.html",
  "/seo-market-expansion": "seo-market-expansion.html",
  "/website-care": "website-care.html",
  "/about": "about.html",
  "/pricing": "pricing.html",
  "/contact": "contact.html",
  "/card-financing": "card-financing.html",
  "/privacy-policy": "privacy-policy.html",
  "/terms": "terms.html",
  "/scan": "scan.html",
  "/thanks": "thanks.html",
  "/contact-thanks": "contact-thanks.html",
};

// Hidden pages send visitors elsewhere with a temporary (302) redirect.
// The page file stays in place; delete an entry here to turn its page back on.
export const hiddenPublicPages: Record<string, string> = {
  "/pricing": "/contact",
};

const hiddenPublicPageRedirects: Record<string, string> = Object.fromEntries(
  Object.entries(hiddenPublicPages).flatMap(([url, target]) => [
    [url, target], [`${url}/`, target], [`/${cleanPublicPageFiles[url]}`, target],
  ]),
);

export const cleanPublicPageRedirects: Record<string, string> = {
  ...Object.fromEntries(Object.entries(cleanPublicPageFiles).flatMap(([url, file]) => [
    [`/${file}`, url], [`${url}/`, url],
  ])),
  "/index.html": "/",
};

export function registerCleanPublicPageRedirects(app: Express) {
  app.use((req, res, next) => {
    if (req.method !== "GET" && req.method !== "HEAD") return next();

    const query = req.originalUrl.slice(req.path.length);
    const hiddenTarget = hiddenPublicPageRedirects[req.path];
    if (hiddenTarget) return res.redirect(302, hiddenTarget + query);

    const cleanPath = cleanPublicPageRedirects[req.path];
    if (!cleanPath) return next();

    return res.redirect(301, cleanPath + query);
  });
}
