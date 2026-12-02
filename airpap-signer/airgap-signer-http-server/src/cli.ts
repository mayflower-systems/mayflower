#!/usr/bin/env node
import * as NodeRuntime from "@effect/platform-node/NodeRuntime"
import { start } from "./start.ts"

NodeRuntime.runMain(start())
