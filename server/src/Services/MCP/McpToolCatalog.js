import { MCP_TOOLS } from './mcpToolDefinitions.js';

const deepCopy = (value) => JSON.parse(JSON.stringify(value));

class McpToolCatalog {
    constructor() {
        this.tools = MCP_TOOLS;
    }

    getCatalog() {
        return deepCopy(this.tools);
    }

    get(name) {
        const tool = this.tools.find((t) => t.name === name);
        return tool ? deepCopy(tool) : null;
    }

    getDefaultDescription(name) {
        return this.get(name)?.defaultDescription || null;
    }

    has(name) {
        return this.tools.some((t) => t.name === name);
    }

    names() {
        return this.tools.map((t) => t.name);
    }

    resolveMeta(name, mcpConfig) {
        const catalog = this.get(name);
        if (!catalog) return null;
        const cfg = mcpConfig?.tools?.[name] || {};
        return {
            enabled: cfg.enabled !== false,
            description: (cfg.description || '').trim() || catalog.defaultDescription,
        };
    }
}

export { McpToolCatalog };
