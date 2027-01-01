/// <reference types="node" />
import { PassThrough } from "node:stream";

export const stdout = new PassThrough();
export const stderr = new PassThrough();
