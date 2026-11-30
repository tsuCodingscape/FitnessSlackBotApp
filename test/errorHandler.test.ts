import { describe, it, expect, vi } from "vitest";
import type { Request, Response, NextFunction } from "express";
import { Prisma } from "@prisma/client";
import { errorHandler } from "../src/api/errorHandler.js";

function run(err: unknown) {
  const res = {
    statusCode: 200,
    body: undefined as unknown,
    status(code: number) {
      res.statusCode = code;
      return res;
    },
    json(body: unknown) {
      res.body = body;
      return res;
    },
  };
  errorHandler(err, {} as Request, res as unknown as Response, (() => {}) as NextFunction);
  return res;
}

function prismaError(code: string) {
  return new Prisma.PrismaClientKnownRequestError("db error", { code, clientVersion: "test" });
}

describe("errorHandler", () => {
  it("maps known Prisma errors to 404, 400 and 409", () => {
    expect(run(prismaError("P2025")).statusCode).toBe(404);
    expect(run(prismaError("P2003")).statusCode).toBe(400);
    expect(run(prismaError("P2002")).statusCode).toBe(409);
  });

  it("returns 400 for a malformed JSON body instead of 500", () => {
    // Shape of the error express.json() (body-parser) raises on bad JSON.
    const err = Object.assign(new SyntaxError("Unexpected token } in JSON at position 9"), {
      status: 400,
      expose: true,
      type: "entity.parse.failed",
    });
    const res = run(err);
    expect(res.statusCode).toBe(400);
    expect(res.body).toEqual({ error: "Unexpected token } in JSON at position 9" });
  });

  it("hides the message of a 4xx error that is not marked exposable", () => {
    const res = run(Object.assign(new Error("internal detail"), { status: 413 }));
    expect(res.statusCode).toBe(413);
    expect(res.body).toEqual({ error: "Bad request" });
  });

  it("returns 500 for anything else", () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(run(new Error("boom")).statusCode).toBe(500);
    expect(run(Object.assign(new Error("upstream"), { status: 502 })).statusCode).toBe(500);
    spy.mockRestore();
  });
});
