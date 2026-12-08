export const MCP_TOOLS = [
    {
        name: 'ask',
        defaultDescription: 'Answer a question based on the documents indexed in Qdrant (RAG). Uses vector search in Qdrant + LLM answer.',
        requires: ['search'],
        params: [{ name: 'question', type: 'string', required: true, description: 'Die Frage, die beantwortet werden soll' }],
    },
    {
        name: 'search',
        defaultDescription: 'Search the documents indexed in Qdrant using vector search. Returns raw hits without LLM.',
        requires: ['search'],
        params: [
            { name: 'question', type: 'string', required: true },
            { name: 'source', type: 'string', required: false },
            { name: 'heading', type: 'string', required: false },
            { name: 'page', type: 'number', required: false },
        ],
    },
    {
        name: 'get_collections',
        defaultDescription: 'List all Qdrant collections with name, point count and vector configuration.',
        requires: ['search'],
        params: [],
    },
    {
        name: 'list_images',
        defaultDescription: 'List all images extracted from a file (hash, page, caption, size). Call this first to learn available image hashes for get_image.',
        requires: ['images'],
        params: [{ name: 'source', type: 'string', required: true }],
        requiresImages: true,
    },
    {
        name: 'get_image',
        defaultDescription: 'Return an extracted image as an image resource, identified by hash (from list_images). The image is shown to the user; vision models see it when include_image=true.',
        requires: ['images'],
        params: [{ name: 'hash', type: 'string', required: true }],
        requiresImages: true,
    },
    {
        name: 'get_image_analysis',
        defaultDescription: 'Return the LLM image analysis for an image identified by hash (from list_images): description, structured table (if any) and linked text chunks.',
        requires: ['images'],
        params: [{ name: 'hash', type: 'string', required: true }],
        requiresImages: true,
    },
];
