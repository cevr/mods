import { providersLaws } from "../laws.ts"
import * as MemoryProviders from "./providers.ts"

providersLaws("memory Providers", (folders, bindings) => MemoryProviders.layer(folders, bindings))
