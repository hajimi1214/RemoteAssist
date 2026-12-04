import assert from "node:assert/strict";
import test from "node:test";
import { classifyServiceAddress, serviceProfileDescription, serviceProfileLabel } from "./serviceProfile.ts";

test("derives local, LAN, and self-hosted service profiles from the saved address", () => {
  assert.equal(classifyServiceAddress("http://localhost:8080", false), "invalid");
  assert.equal(classifyServiceAddress("https://127.0.0.1:8443"), "local");
  assert.equal(classifyServiceAddress("https://192.168.0.20:8443"), "lan");
  assert.equal(classifyServiceAddress("http://10.0.0.8:8080"), "invalid");
  assert.equal(classifyServiceAddress("https://assist.home.local"), "lan");
  assert.equal(classifyServiceAddress("https://[fd12:3456::10]:8443"), "lan");
  assert.equal(classifyServiceAddress("https://169.254.1.2"), "lan");
  assert.equal(classifyServiceAddress("https://assist.home.arpa."), "lan");
  assert.equal(classifyServiceAddress("https://assist.local."), "lan");
  assert.equal(classifyServiceAddress("https://169.254.evil.example"), "self-hosted");
  assert.equal(classifyServiceAddress("https://assist.example.org"), "self-hosted");
});

test("classifies local HTTP as a usable service only in development builds", () => {
  for (const address of ["http://localhost:8080", "http://127.0.0.1:8080", "http://desk.localhost:8080"]) {
    assert.equal(classifyServiceAddress(address, true), "local", address);
    assert.equal(classifyServiceAddress(address, false), "invalid", address);
  }
  assert.equal(classifyServiceAddress("http://assist.example.org", true), "invalid");
  assert.equal(classifyServiceAddress("http://192.168.0.20:8080", true), "invalid");
});

test("does not classify invalid, empty, or non-HTTPS public addresses as usable profiles", () => {
  assert.equal(classifyServiceAddress(""), "unconfigured");
  assert.equal(classifyServiceAddress("not a URL"), "invalid");
  assert.equal(classifyServiceAddress("http://assist.example.org"), "invalid");
  assert.equal(classifyServiceAddress("http://192.168.0.20:8080"), "invalid");
  assert.equal(classifyServiceAddress("https://assist.example.org/path"), "invalid");
  assert.equal(classifyServiceAddress("https://user:secret@assist.example.org"), "invalid");
  assert.equal(serviceProfileLabel("unconfigured"), "尚未配置");
  assert.match(serviceProfileDescription("lan"), /HTTPS/);
  assert.match(serviceProfileDescription("local"), /localhost/);
});
