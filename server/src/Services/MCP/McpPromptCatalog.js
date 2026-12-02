import { MCP_PROMPTS } from './mcpPromptDefinitions.js';

const deepCopy = (value) => JSON.parse(JSON.stringify(value));

class McpPromptCatalog {
    constructor() {
        this.prompts = MCP_PROMPTS;
    }

    getCatalog() {
        return deepCopy(this.prompts);
    }

    get(name) {
        const prompt = this.prompts.find((p) => p.name === name);
        return prompt ? deepCopy(prompt) : null;
    }

    getDefaultDescription(name) {
        return this.get(name)?.defaultDescription || null;
    }

    has(name) {
        return this.prompts.some((p) => p.name === name);
    }

    names() {
        return this.prompts.map((p) => p.name);
    }

    resolveMeta(name, mcpConfig) {
        const catalog = this.get(name);
        if (!catalog) return null;
        const cfg = mcpConfig?.prompts?.[name] || {};
        return {
            enabled: cfg.enabled !== false,
            description: (cfg.description || '').trim() || catalog.defaultDescription,
        };
    }
}

export { McpPromptCatalog };
