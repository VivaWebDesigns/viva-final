import { afterAll, beforeAll, describe, expect, it } from "vitest";
import express from "express";
import http from "http";
import {
  cleanPublicPageFiles,
  cleanPublicPageRedirects,
  hiddenPublicPages,
  registerCleanPublicPageRedirects,
} from "../../server/public-pages";

let server: http.Server;
let baseUrl: string;

beforeAll(async () => {
  const app = express();
  registerCleanPublicPageRedirects(app);
  Object.keys(cleanPublicPageFiles).forEach((cleanPath) => {
    app.get(cleanPath, (_req, res) => {
      res.status(200).send("clean page");
    });
  });

  server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const address = server.address() as { port: number };
  baseUrl = `http://localhost:${address.port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve())),
  );
});

const isHidden = (path: string) =>
  Object.keys(hiddenPublicPages).some((hidden) => path === hidden || path === `${hidden}/` || path === `/${cleanPublicPageFiles[hidden]}`);

describe("legacy public page redirects", () => {
  it.each(Object.entries(cleanPublicPageRedirects).filter(([legacyPath]) => !isHidden(legacyPath)))(
    "redirects %s permanently to %s",
    async (legacyPath, cleanPath) => {
      const response = await fetch(baseUrl + legacyPath, { redirect: "manual" });
      expect(response.status).toBe(301);
      expect(response.headers.get("location")).toBe(cleanPath);
    },
  );

  it.each(Object.keys(cleanPublicPageFiles).filter((cleanPath) => !isHidden(cleanPath)))(
    "does not redirect the clean URL %s",
    async (cleanPath) => {
      const response = await fetch(baseUrl + cleanPath, { redirect: "manual" });
      expect(response.status).toBe(200);
      expect(response.headers.get("location")).toBeNull();
    },
  );

  it.each(Object.entries(hiddenPublicPages).flatMap(([url, target]) => [
    [url, target], [`${url}/`, target], [`/${cleanPublicPageFiles[url]}`, target],
  ]))("temporarily redirects hidden page %s to %s", async (hiddenPath, target) => {
    const response = await fetch(baseUrl + hiddenPath + "?ref=x", { redirect: "manual" });
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe(target + "?ref=x");
  });
});
