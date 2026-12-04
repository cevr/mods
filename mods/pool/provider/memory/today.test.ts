import { storedLaws } from "../laws.ts"
import { DEFAULTS, OPTION_FIELDS, PROVIDERS, REPORT_FIELDS, REPORT_METHODS } from "./today.fixture.ts"

storedLaws("today's providers as data", () => ({ providers: PROVIDERS, defaults: DEFAULTS, methods: Object.keys(REPORT_METHODS), fields: Object.keys(REPORT_FIELDS), options: Object.keys(OPTION_FIELDS) }))
