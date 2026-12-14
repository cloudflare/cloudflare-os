import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  devAdmins,
  devSuperAdmins,
  getDevServerConfig,
  getWranglerPortFromBackendHost,
} from "./dev-server-config.ts";

describe("getWranglerPortFromBackendHost", () => {
  it("extracts a port from a localhost backend host", () => {
    assert.equal(getWranglerPortFromBackendHost("localhost:9000"), "9000");
  });

  it("extracts a port from an IPv6 backend host", () => {
    assert.equal(getWranglerPortFromBackendHost("[::1]:9001"), "9001");
  });

  it("returns null when the backend host has no port", () => {
    assert.equal(getWranglerPortFromBackendHost("localhost"), null);
  });

  it("rejects invalid ports", () => {
    assert.throws(
        () => getWranglerPortFromBackendHost("localhost:99999"),
        /VITE_BACKEND_HOST must include a valid port/);
  });

  it("rejects invalid IPv6 ports", () => {
    assert.throws(
        () => getWranglerPortFromBackendHost("[::1]:99999"),
        /VITE_BACKEND_HOST must include a valid port/);
  });

  it("rejects port zero", () => {
    assert.throws(
        () => getWranglerPortFromBackendHost("localhost:0"),
        /VITE_BACKEND_HOST must include a valid port/);
  });

  it("rejects invalid hosts", () => {
    assert.throws(
        () => getWranglerPortFromBackendHost("http://localhost:9000"),
        /VITE_BACKEND_HOST must include a valid host/);
  });
});

describe("getDevServerConfig", () => {
  it("uses VITE_BACKEND_HOST as the public host and Wrangler port", () => {
    assert.deepEqual(getDevServerConfig([], "localhost:9000"), {
      backendHost: "localhost:9000",
      wranglerPort: "9000",
    });
  });

  it("uses --port as the public host and Wrangler port", () => {
    assert.deepEqual(getDevServerConfig(["--port", "8899"]), {
      backendHost: "localhost:8899",
      wranglerPort: "8899",
    });
  });

  it("accepts --port=value", () => {
    assert.deepEqual(getDevServerConfig(["--port=8899"]), {
      backendHost: "localhost:8899",
      wranglerPort: "8899",
    });
  });

  for (const args of [["--port"], ["--port", "nope"], ["--port=0"], ["--port=65536"]]) {
    it(`rejects invalid arguments: ${args.join(" ")}`, () => {
      assert.throws(() => getDevServerConfig(args), /--port must be an integer between 1 and 65535/);
    });
  }
});

describe("devAdmins", () => {
  it("leaves only admin when ADMINS is unset", () => {
    assert.deepEqual(devAdmins(undefined), ["admin"]);
  });

  for (const value of ["", "   ", ",", " , ,"]) {
    it(`leaves only admin when ADMINS names nobody: ${JSON.stringify(value)}`, () => {
      assert.deepEqual(devAdmins(value), ["admin"]);
    });
  }

  it("replaces the list with the usernames ADMINS names", () => {
    assert.deepEqual(devAdmins("admin,grace"), ["admin", "grace"]);
    assert.deepEqual(devAdmins("grace"), ["grace"]);
  });

  it("trims each username and drops the empty entries", () => {
    assert.deepEqual(devAdmins(" admin , grace ,"), ["admin", "grace"]);
  });
});

describe("devSuperAdmins", () => {
  it("leaves only admin while SUPER_ADMINS is unset", () => {
    assert.deepEqual(devSuperAdmins(undefined), ["admin"]);
  });

  for (const value of ["", "   ", ","]) {
    it(`names nobody when SUPER_ADMINS is set to nobody: ${JSON.stringify(value)}`, () => {
      assert.deepEqual(devSuperAdmins(value), []);
    });
  }

  it("replaces the list with the usernames SUPER_ADMINS names", () => {
    assert.deepEqual(devSuperAdmins(" grace , ada"), ["grace", "ada"]);
  });
});
