(function initAiTools(globalScope) {
  // POLICY: only register surfaces where the user actually operates an AI
  // tool in the browser (types a prompt, generates media, runs an agent).
  // Corporate/marketing/docs sites are deliberately absent — visiting
  // openai.com or anthropic.com is reading a website, not using an LLM.
  // Prefer the app host (chat.mistral.ai, app.runwayml.com) or a path
  // prefix on multi-use domains (cursor.com/agents, x.com/i/grok).
  //
  // Keys are registrable domains or specific subdomains. Lookup strips
  // "www." and walks up parent domains, so "chat.z.ai" matches "z.ai".
  // pathPrefix/pathPrefixes limit tracking to specific paths.
  const AI_TOOLS = {
    // Chat assistants
    'claude.ai': { name: 'Claude', company: 'Anthropic' },
    'console.anthropic.com': { name: 'Anthropic Workbench', company: 'Anthropic', pathPrefix: '/workbench' },
    'chatgpt.com': { name: 'ChatGPT', company: 'OpenAI' },
    'chat.openai.com': { name: 'ChatGPT', company: 'OpenAI' },
    'platform.openai.com': { name: 'OpenAI Playground', company: 'OpenAI', pathPrefix: '/playground' },
    'grok.com': { name: 'Grok', company: 'xAI' },
    'grok.x.ai': { name: 'Grok', company: 'xAI' },
    'x.com': { name: 'Grok', company: 'xAI', pathPrefix: '/i/grok' },
    'chat.deepseek.com': { name: 'DeepSeek', company: 'DeepSeek' },
    'copilot.microsoft.com': { name: 'Microsoft Copilot', company: 'Microsoft' },
    'meta.ai': { name: 'Meta AI', company: 'Meta' },
    'kimi.com': { name: 'Kimi', company: 'Moonshot AI' },
    'chat.qwen.ai': { name: 'Qwen Chat', company: 'Alibaba' },
    'z.ai': { name: 'Z.ai', company: 'Zhipu AI' },
    'chat.mistral.ai': { name: 'Mistral (Le Chat)', company: 'Mistral AI' },
    'perplexity.ai': { name: 'Perplexity', company: 'Perplexity' },
    'you.com': { name: 'You.com', company: 'You.com' },
    'poe.com': { name: 'Poe', company: 'Quora' },
    'phind.com': { name: 'Phind', company: 'Phind' },
    'lmarena.ai': { name: 'LMArena', company: 'Arena' },
    'arena.ai': { name: 'Arena', company: 'Arena' },
    'character.ai': { name: 'Character AI', company: 'Character AI' },
    'my.replika.ai': { name: 'Replika', company: 'Replika' },
    'manus.im': { name: 'Manus', company: 'Manus', pathPrefix: '/app' },
    'genspark.ai': { name: 'Genspark', company: 'Genspark' },

    // Google
    'gemini.google.com': { name: 'Gemini', company: 'Google' },
    'aistudio.google.com': { name: 'AI Studio', company: 'Google' },
    'notebooklm.google.com': { name: 'NotebookLM', company: 'Google' },
    'labs.google': { name: 'Google Labs (Flow/Whisk/ImageFX)', company: 'Google', pathPrefixes: ['/fx', '/flow'] },
    'jules.google': { name: 'Jules', company: 'Google' },
    'jules.google.com': { name: 'Jules', company: 'Google' },

    // Coding & app builders
    'github.com': { name: 'GitHub Copilot', company: 'GitHub', pathPrefix: '/copilot' },
    'cursor.com': { name: 'Cursor', company: 'Cursor', pathPrefix: '/agents' },
    'v0.app': { name: 'v0', company: 'Vercel' },
    'lovable.dev': { name: 'Lovable', company: 'Lovable' },
    'bolt.new': { name: 'Bolt', company: 'StackBlitz' },
    'replit.com': { name: 'Replit', company: 'Replit' },
    'app.base44.com': { name: 'Base44', company: 'Wix' },

    // Video generation
    'sora.chatgpt.com': { name: 'Sora', company: 'OpenAI' },
    'sora.com': { name: 'Sora', company: 'OpenAI' },
    'app.arcads.ai': { name: 'Arcads', company: 'Arcads' },
    'higgsfield.ai': { name: 'Higgsfield', company: 'Higgsfield' },
    'app.runwayml.com': { name: 'Runway', company: 'Runway' },
    'pika.art': { name: 'Pika', company: 'Pika' },
    'lumalabs.ai': { name: 'Luma Dream Machine', company: 'Luma AI', pathPrefix: '/dream-machine' },
    'kling.ai': { name: 'Kling AI', company: 'Kuaishou', pathPrefixes: ['/app', '/canvas'] },
    'hailuoai.video': { name: 'Hailuo AI', company: 'MiniMax' },
    'app.heygen.com': { name: 'HeyGen', company: 'HeyGen' },
    'app.synthesia.io': { name: 'Synthesia', company: 'Synthesia' },
    'ai.invideo.io': { name: 'InVideo AI', company: 'InVideo' },

    // Image generation & photo
    'midjourney.com': { name: 'Midjourney', company: 'Midjourney' },
    'app.leonardo.ai': { name: 'Leonardo AI', company: 'Leonardo' },
    'ideogram.ai': { name: 'Ideogram', company: 'Ideogram' },
    'krea.ai': { name: 'Krea', company: 'Krea' },
    'recraft.ai': { name: 'Recraft', company: 'Recraft' },
    'firefly.adobe.com': { name: 'Adobe Firefly', company: 'Adobe' },
    'civitai.com': { name: 'Civitai', company: 'Civitai', pathPrefix: '/generate' },
    'app.photoroom.com': { name: 'PhotoRoom', company: 'PhotoRoom' },
    'fal.ai': { name: 'fal.ai', company: 'fal', pathPrefixes: ['/models', '/dashboard'] },

    // Audio & music
    'elevenlabs.io': { name: 'ElevenLabs', company: 'ElevenLabs', pathPrefix: '/app' },
    'suno.com': { name: 'Suno', company: 'Suno' },
    'udio.com': { name: 'Udio', company: 'Udio' },

    // Writing & productivity
    'app.jasper.ai': { name: 'Jasper', company: 'Jasper' },
    'app.writesonic.com': { name: 'Writesonic', company: 'Writesonic' },
    'app.copy.ai': { name: 'Copy.ai', company: 'Copy.ai' },
    'app.rytr.me': { name: 'Rytr', company: 'Rytr' },
    'gamma.app': { name: 'Gamma', company: 'Gamma' },

    // Platforms & hosted playgrounds
    'huggingface.co': { name: 'Hugging Face', company: 'HuggingFace', pathPrefixes: ['/chat', '/spaces'] },
    'groq.com': { name: 'Groq', company: 'Groq' },
    'api.together.ai': { name: 'Together AI', company: 'Together AI' },
    'replicate.com': { name: 'Replicate', company: 'Replicate' },
    'studio.ai21.com': { name: 'AI21 Studio', company: 'AI21 Labs' },

    // Cribble
    'cribble.dev': {
      name: 'Cribble',
      company: 'Cribble',
      pathPrefixes: ['/dashboard', '/leaderboard']
    }
  }

  // Exact match first, then strip "www.", then walk up parent domains so
  // subdomains like chat.z.ai resolve to their registered entry.
  function resolveTool(hostname) {
    if (typeof hostname !== 'string' || !hostname) return null
    let host = hostname.toLowerCase()
    if (host.startsWith('www.')) host = host.slice(4)
    while (host.includes('.')) {
      const tool = AI_TOOLS[host]
      if (tool) return tool
      host = host.slice(host.indexOf('.') + 1)
    }
    return null
  }

  function isDomainTracked(hostname, pathname) {
    const tool = resolveTool(hostname)
    if (!tool) return false
    const pathPrefixes = tool.pathPrefixes || (tool.pathPrefix ? [tool.pathPrefix] : null)
    if (!pathPrefixes) return true
    if (typeof pathname !== 'string') return false
    // Segment boundary: github.com/copilotkit must not count as /copilot.
    return pathPrefixes.some((prefix) => pathname === prefix || pathname.startsWith(prefix + '/'))
  }

  globalScope.AI_TOOLS = Object.freeze(AI_TOOLS)
  globalScope.resolveTool = resolveTool
  globalScope.isDomainTracked = isDomainTracked
})(self)
