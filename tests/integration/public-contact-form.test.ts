import { describe, it, expect, vi, beforeEach } from "vitest";
import express from "express";
import http from "node:http";

// ── Mocks ─────────────────────────────────────────────────────────────────────

const mocks = vi.hoisted(() => ({
  createContact: vi.fn(),
  send: vi.fn(),
  enqueueJob: vi.fn(),
}));
vi.mock("../../server/storage", () => ({ storage: { createContact: mocks.createContact } }));
vi.mock("../../server/db", () => ({ db: {} }));
vi.mock("resend", () => ({ Resend: class { emails = { send: mocks.send }; } }));
vi.mock("../../server/features/workflow/queue", () => ({ enqueueJob: mocks.enqueueJob }));
vi.mock("../../server/features", () => ({ default: express.Router() }));
vi.mock("../../server/features/chat/socket", () => ({ initSocket: vi.fn() }));
vi.mock("../../server/features/sab-mcp/routes", () => ({ registerSabMcpRoutes: vi.fn() }));
vi.mock("../../server/public-scan-report", () => ({ registerPublicScanReportRoutes: vi.fn() }));
vi.mock("../../server/public-email-unsubscribe", () => ({ registerPublicEmailUnsubscribeRoutes: vi.fn() }));

async function buildContactApp() {
  const { registerRoutes } = await import("../../server/routes");
  const app = express();
  app.use(express.json());
  await registerRoutes(http.createServer(app), app);
  return app;
}

// ── HTTP helper ───────────────────────────────────────────────────────────────

function post(app: express.Application, path: string, body: unknown) {
  return new Promise<{ status: number; body: unknown }>((resolve, reject) => {
    const server = http.createServer(app);
    server.listen(0, () => {
      const { port } = server.address() as { port: number };
      fetch(`http://localhost:${port}${path}`, {
        method: "POST",
        redirect: "manual",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      }).then(async (res) => {
        const json = await res.json().catch(() => null);
        server.close(() => resolve({ status: res.status, body: json }));
      }).catch((err) => server.close(() => reject(err)));
    });
  });
}

const VALID_PAYLOAD = {
  name: "Maria Lopez",
  phone: "512-555-0100",
  email: "maria@example.com",
  city: "Austin",
  trade: "Painting",
  message: "Need a quote",
};

// ── Tests ─────────────────────────────────────────────────────────────────────

describe("Public form email delivery", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.send.mockResolvedValue({ data: { id: "provider-id" }, error: null });
  });

  it("emails the submission directly and returns the delivery ID", async () => {
    const app = await buildContactApp();
    const { status, body } = await post(app, "/api/contacts", VALID_PAYLOAD);
    expect(status).toBe(201);
    expect(body).toMatchObject({ id: "provider-id" });
    expect(mocks.send).toHaveBeenCalledOnce();
    expect(mocks.send.mock.calls[0][0]).toMatchObject({
      replyTo: VALID_PAYLOAD.email,
      text: expect.stringContaining(VALID_PAYLOAD.message),
    });
    expect(mocks.createContact).not.toHaveBeenCalled();
    expect(mocks.enqueueJob).not.toHaveBeenCalled();
  });

  it("accepts a contact request without a phone number", async () => {
    const app = await buildContactApp();
    const { phone: _phone, ...payloadWithoutPhone } = VALID_PAYLOAD;
    const { status } = await post(app, "/api/contacts", payloadWithoutPhone);
    expect(status).toBe(201);
    expect(mocks.send.mock.calls[0][0].text).not.toContain("Phone:");
  });

  it("sends the public contact, scan and demo forms directly to the notification inbox", async () => {
    const app = await buildContactApp();
    const payload = { ...VALID_PAYLOAD, business: "Example Co", address: "123 Main", service: "Painting" };
    for (const path of ["/contact-submit", "/scan-submit", "/api/inquiries"]) {
      const { status } = await post(app, path, payload);
      expect(status).toBe(path === "/api/inquiries" ? 201 : 303);
    }
    expect(mocks.send).toHaveBeenCalledTimes(3);
    for (const [email] of mocks.send.mock.calls) {
      expect(email.to).toBe(process.env.CONTACT_NOTIFICATION_EMAIL || "matt@vivawebdesigns.com");
      expect(email.replyTo).toBe(payload.email);
      expect(email.text).toContain(payload.message);
    }
    expect(mocks.createContact).not.toHaveBeenCalled();
    expect(mocks.enqueueJob).not.toHaveBeenCalled();
  });

  it("returns 400 when required fields are missing", async () => {
    const app = await buildContactApp();
    const { status, body } = await post(app, "/api/contacts", { email: "only@email.com" });
    expect(status).toBe(400);
    expect((body as any).message).toBe("Invalid data");
    expect(mocks.createContact).not.toHaveBeenCalled();
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it("returns 201 silently when honeypot field is populated (bot discard)", async () => {
    const app = await buildContactApp();
    const { status, body } = await post(app, "/api/contacts", {
      ...VALID_PAYLOAD,
      honeypot: "bot-content",
    });
    expect(status).toBe(201);
    expect((body as any).id).toBe("ok");
    expect(mocks.createContact).not.toHaveBeenCalled();
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it("asks the visitor to retry when the provider rejects the email", async () => {
    mocks.send.mockResolvedValueOnce({ data: null, error: { message: "Provider unavailable" } });
    const app = await buildContactApp();
    const { status } = await post(app, "/contact-submit", { ...VALID_PAYLOAD, business: "Example Co" });
    expect(status).toBe(502);
    expect(mocks.createContact).not.toHaveBeenCalled();
    expect(mocks.enqueueJob).not.toHaveBeenCalled();
  });
});
