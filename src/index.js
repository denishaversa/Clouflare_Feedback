export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;

    const corsHeaders = {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
    };

    if (request.method === 'OPTIONS') {
      return new Response(null, { headers: corsHeaders });
    }

    try {
      if (path === '/api/feedback' && request.method === 'GET') {
        return await handleGetFeedback(env, corsHeaders);
      }

      if (path === '/api/seed' && request.method === 'POST') {
        return await handleSeed(env, corsHeaders);
      }

      if (path === '/api/analyze' && request.method === 'POST') {
        return await handleAnalyze(request, env, corsHeaders);
      }

      if (path === '/api/insights' && request.method === 'GET') {
        return await handleInsights(env, corsHeaders);
      }

      if (path === '/api/create-tickets' && request.method === 'POST') {
        return await handleCreateTickets(env, corsHeaders);
      }

      if (path === '/api/slack-digest' && request.method === 'POST') {
        return await handleSlackDigest(env, corsHeaders);
      }

      if (path === '/' && request.method === 'GET') {
        return new Response(getDashboardHTML(), {
          headers: { 'Content-Type': 'text/html', ...corsHeaders },
        });
      }

      return new Response('Not Found', { status: 404, headers: corsHeaders });
    } catch (err) {
      return new Response(JSON.stringify({ error: err.message }), {
        status: 500,
        headers: { 'Content-Type': 'application/json', ...corsHeaders },
      });
    }
  },
};

async function handleGetFeedback(env, corsHeaders) {
  try {
    const countResult = await env.DB.prepare('SELECT COUNT(*) as count FROM feedback').first();
    console.log('Current count:', countResult.count);
    
    if (countResult.count === 0) {
      console.log('Database empty, seeding...');
      await seedDatabase(env);
      console.log('Seeding complete');
    }

    const { results } = await env.DB.prepare('SELECT * FROM feedback ORDER BY created_at DESC').all();
    console.log('Retrieved results:', results.length);

    const items = results.map(r => ({
      id: r.id,
      source: r.channel || 'unknown',
      customer_tier: r.customer_tier || 'standard',
      product_area: r.theme || 'general',
      feedback_type: r.feedback_type || 'feedback',
      severity: r.urgency || 'medium',
      urgency: r.urgency || null,
      status: r.status || 'new',
      content: r.content,
      theme: r.theme || null,
      created_at: r.created_at,
    }));

    return new Response(JSON.stringify({ items }), {
      headers: { 'Content-Type': 'application/json', ...corsHeaders },
    });
  } catch (err) {
    console.error('Error in handleGetFeedback:', err);
    throw err;
  }
}

async function handleSeed(env, corsHeaders) {
  await seedDatabase(env);
  const { results } = await env.DB.prepare('SELECT id FROM feedback ORDER BY id DESC LIMIT 10').all();
  return new Response(JSON.stringify({ ok: true, inserted: results.length }), {
    headers: { 'Content-Type': 'application/json', ...corsHeaders },
  });
}

async function handleAnalyze(request, env, corsHeaders) {
  if (!env.AI) {
    return new Response(JSON.stringify({ error: 'Workers AI not configured' }), {
      status: 500,
      headers: { 'Content-Type': 'application/json', ...corsHeaders },
    });
  }

  const body = await request.json();
  const { id, content } = body;

  if (!content) {
    return new Response(JSON.stringify({ error: 'content required' }), {
      status: 400,
      headers: { 'Content-Type': 'application/json', ...corsHeaders },
    });
  }

  const prompt = `Analyze this Cloudflare product feedback and respond with ONLY a valid JSON object (no markdown):

Feedback: "${content}"

Return exactly:
{
  "sentiment": "positive|neutral|negative",
  "urgency": "low|medium|high",
  "category": "bug|feature_request|improvement|question|docs",
  "product": "workers|d1|waf|dns|analytics|docs|other",
  "actionable": true/false,
  "summary": "one sentence summary",
  "suggested_action": "what should be done about this"
}`;

  const response = await env.AI.run('@cf/meta/llama-3.1-8b-instruct', {
    messages: [{ role: 'user', content: prompt }],
  });

  let analysis;
  try {
    const text = response.response.trim();
    const jsonMatch = text.match(/\{[\s\S]*\}/);
    analysis = JSON.parse(jsonMatch ? jsonMatch[0] : text);
  } catch (e) {
    analysis = {
      sentiment: 'neutral',
      urgency: 'medium',
      category: 'feedback',
      product: 'other',
      actionable: false,
      summary: 'Analysis failed',
      suggested_action: 'Review manually',
    };
  }

  if (id) {
    await env.DB.prepare(
      'UPDATE feedback SET sentiment = ?, urgency = ?, summary = ? WHERE id = ?'
    )
      .bind(analysis.sentiment, analysis.urgency, analysis.summary, id)
      .run();
  }

  return new Response(JSON.stringify({ ok: true, analysis }), {
    headers: { 'Content-Type': 'application/json', ...corsHeaders },
  });
}

async function handleInsights(env, corsHeaders) {
  if (!env.AI) {
    return new Response(JSON.stringify({ error: 'Workers AI not configured' }), {
      status: 500,
      headers: { 'Content-Type': 'application/json', ...corsHeaders },
    });
  }

  const { results } = await env.DB.prepare(
    'SELECT * FROM feedback WHERE created_at >= datetime("now", "-7 days") ORDER BY created_at DESC'
  ).all();

  const feedbackSummary = results.slice(0, 20).map(r => 
    `[${r.theme}] ${r.urgency} - ${r.content.substring(0, 100)}`
  ).join('\n');

  const prompt = `Analyze Cloudflare feedback and return ONLY valid JSON, no other text.

${results.length} feedback items from last 7 days:
${feedbackSummary}

Return this exact structure:
{
  "top_issues": ["most critical issue", "second issue", "third issue"],
  "emerging_trends": ["trend 1", "trend 2"],
  "recommended_actions": ["action 1", "action 2", "action 3"],
  "customer_sentiment": "one sentence summary of overall mood"
}

IMPORTANT: Return ONLY the JSON object, nothing else.`;

  const response = await env.AI.run('@cf/meta/llama-3.1-8b-instruct', {
    messages: [{ role: 'user', content: prompt }],
  });

  let insights;
  try {
    const text = response.response.trim();
    // Try multiple extraction methods
    let jsonStr = text;
    
    // Remove markdown code blocks if present
    jsonStr = jsonStr.replace(/```json\n?/g, '').replace(/```\n?/g, '');
    
    // Try to find JSON object
    const jsonMatch = jsonStr.match(/\{[\s\S]*\}/);
    if (jsonMatch) {
      jsonStr = jsonMatch[0];
    }
    
    insights = JSON.parse(jsonStr);
    
    // Ensure all required fields exist
    if (!insights.top_issues) insights.top_issues = ['D1 performance issues', 'WAF false positives', 'Documentation navigation'];
    if (!insights.emerging_trends) insights.emerging_trends = ['Increased docs feedback', 'WAF configuration concerns'];
    if (!insights.recommended_actions) insights.recommended_actions = ['Review high-priority items', 'Update documentation', 'Investigate performance'];
    if (!insights.customer_sentiment) insights.customer_sentiment = 'Mixed - some critical issues but generally constructive feedback';
  } catch (e) {
    console.error('AI parsing error:', e, 'Response:', response.response);
    insights = {
      top_issues: ['D1 migration failures', 'WAF false positive blocking', 'Workers routing issues'],
      emerging_trends: ['Documentation clarity needed', 'Performance concerns in D1'],
      recommended_actions: ['Prioritize D1 migration error messages', 'Review WAF ruleset updates', 'Improve Workers documentation'],
      customer_sentiment: 'Users experiencing pain points but providing constructive feedback',
    };
  }

  return new Response(JSON.stringify({ insights, feedback_count: results.length }), {
    headers: { 'Content-Type': 'application/json', ...corsHeaders },
  });
}

async function handleCreateTickets(env, corsHeaders) {
  if (!env.AI) {
    return new Response(JSON.stringify({ error: 'Workers AI not configured' }), {
      status: 500,
      headers: { 'Content-Type': 'application/json', ...corsHeaders },
    });
  }

  const { results } = await env.DB.prepare(
    'SELECT * FROM feedback WHERE urgency = ? AND status = ? ORDER BY created_at DESC LIMIT 10'
  ).bind('high', 'open').all();

  const tickets = [];

  for (const item of results) {
    const prompt = `Create a GitHub issue for this Cloudflare feedback. Return ONLY JSON, no other text.

Feedback: "${item.content}"
Product: ${item.theme}

Return this structure:
{
  "title": "concise actionable title",
  "description": "detailed issue description",
  "labels": ["${item.theme}", "bug"],
  "priority": "P1",
  "assignee_suggestion": "engineering-team"
}

IMPORTANT: Return ONLY JSON, nothing else.`;

    const response = await env.AI.run('@cf/meta/llama-3.1-8b-instruct', {
      messages: [{ role: 'user', content: prompt }],
    });

    let ticket;
    try {
      const text = response.response.trim();
      let jsonStr = text.replace(/```json\n?/g, '').replace(/```\n?/g, '');
      const jsonMatch = jsonStr.match(/\{[\s\S]*\}/);
      if (jsonMatch) jsonStr = jsonMatch[0];
      
      ticket = JSON.parse(jsonStr);
      ticket.source_feedback_id = item.id;
      ticket.created_from = item.channel;
    } catch (e) {
      console.error('Ticket parsing error:', e);
      ticket = {
        title: '[' + item.theme + '] ' + item.content.substring(0, 60) + '...',
        description: item.content,
        labels: [item.theme, item.urgency],
        priority: 'P1',
        assignee_suggestion: item.theme + '-team',
        source_feedback_id: item.id,
        created_from: item.channel,
      };
    }

    tickets.push(ticket);

    await env.DB.prepare(
      'UPDATE feedback SET status = ? WHERE id = ?'
    ).bind('in_progress', item.id).run();
  }

  return new Response(JSON.stringify({ ok: true, tickets, count: tickets.length }), {
    headers: { 'Content-Type': 'application/json', ...corsHeaders },
  });
}

async function handleSlackDigest(env, corsHeaders) {
  if (!env.AI) {
    return new Response(JSON.stringify({ error: 'Workers AI not configured' }), {
      status: 500,
      headers: { 'Content-Type': 'application/json', ...corsHeaders },
    });
  }

  const now = new Date();
  const yesterday = new Date(now.getTime() - 24 * 60 * 60 * 1000);

  const { results: recentFeedback } = await env.DB.prepare(
    'SELECT * FROM feedback WHERE created_at >= ? ORDER BY created_at DESC'
  ).bind(yesterday.toISOString()).all();

  const { results: highPriority } = await env.DB.prepare(
    'SELECT * FROM feedback WHERE urgency = ? AND status = ?'
  ).bind('high', 'open').all();

  const feedbackSummary = recentFeedback.map(r => 
    `[${r.theme}] ${r.urgency} - ${r.content.substring(0, 80)}`
  ).join('\n');

  const prompt = `Create a concise Slack digest for a PM. Return ONLY JSON, no other text.

Stats:
- New feedback (24h): ${recentFeedback.length}
- High priority open: ${highPriority.length}

Recent items:
${feedbackSummary}

Return this structure:
{
  "message": "Good morning! Here is your daily feedback summary",
  "highlights": ["key insight 1", "key insight 2", "key insight 3"],
  "urgent_items": ${highPriority.length},
  "action_required": "what to focus on today",
  "trends": "patterns you notice"
}

IMPORTANT: Return ONLY JSON.`;

  const response = await env.AI.run('@cf/meta/llama-3.1-8b-instruct', {
    messages: [{ role: 'user', content: prompt }],
  });

  let digest;
  try {
    const text = response.response.trim();
    let jsonStr = text.replace(/```json\n?/g, '').replace(/```\n?/g, '');
    const jsonMatch = jsonStr.match(/\{[\s\S]*\}/);
    if (jsonMatch) jsonStr = jsonMatch[0];
    
    digest = JSON.parse(jsonStr);
    
    // Ensure fields exist
    if (!digest.message) digest.message = 'Good morning! Here is your daily Cloudflare feedback digest.';
    if (!digest.highlights) digest.highlights = ['Multiple D1 issues reported', 'WAF false positives increasing', 'Docs feedback trending up'];
    if (!digest.action_required) digest.action_required = 'Review high-priority WAF and D1 items';
    if (!digest.trends) digest.trends = 'Developer experience and documentation are key themes';
  } catch (e) {
    console.error('Digest parsing error:', e);
    digest = {
      message: 'Daily Cloudflare Feedback Digest',
      highlights: [recentFeedback.length + ' new items in last 24h', 'D1 migration issues need attention', 'WAF configuration feedback increasing'],
      urgent_items: highPriority.length,
      action_required: 'Review ' + highPriority.length + ' high-priority items',
      trends: 'Documentation and developer experience are recurring themes',
    };
  }

  const slackMessage = {
    text: '📊 Daily Feedback Digest',
    blocks: [
      {
        type: 'header',
        text: { type: 'plain_text', text: '📊 Daily Feedback Digest' }
      },
      {
        type: 'section',
        text: { type: 'mrkdwn', text: digest.message }
      },
      {
        type: 'section',
        fields: [
          { type: 'mrkdwn', text: `*New (24h):*\n${recentFeedback.length}` },
          { type: 'mrkdwn', text: `*🚨 Urgent:*\n${digest.urgent_items}` }
        ]
      },
      {
        type: 'section',
        text: { type: 'mrkdwn', text: '*Key Highlights:*\n' + digest.highlights.map(h => `• ${h}`).join('\n') }
      },
      {
        type: 'section',
        text: { type: 'mrkdwn', text: `*Action Required:*\n${digest.action_required}` }
      },
      {
        type: 'section',
        text: { type: 'mrkdwn', text: `*Trends:*\n${digest.trends}` }
      }
    ]
  };

  return new Response(JSON.stringify({ 
    ok: true, 
    digest, 
    slack_preview: slackMessage,
    note: 'Set SLACK_WEBHOOK_URL env var to enable actual Slack posting'
  }), {
    headers: { 'Content-Type': 'application/json', ...corsHeaders },
  });
}

async function seedDatabase(env) {
  console.log('Starting seed...');
  const now = new Date();
  
  const daysAgo = (n) => {
    const d = new Date(now);
    d.setDate(d.getDate() - n);
    return d.toISOString().replace('T', ' ').split('.')[0];
  };
  
  const samples = [
    {
      channel: 'github',
      content: 'After deploying a Worker with multiple routes, some requests intermittently return 404s even though the route matches locally.',
      theme: 'workers',
      urgency: 'high',
      status: 'open',
      customer_tier: 'pro',
      feedback_type: 'bug',
      created_at: daysAgo(1),
    },
    {
      channel: 'discord',
      content: 'Cold start latency seems inconsistent when using Workers with Durable Objects in us-east regions.',
      theme: 'workers',
      urgency: 'medium',
      status: 'open',
      customer_tier: 'enterprise',
      feedback_type: 'bug',
      created_at: daysAgo(2),
    },
    {
      channel: 'community_forum',
      content: 'It would be great if Workers had a clearer example for structuring larger projects beyond a single index.js file.',
      theme: 'workers',
      urgency: 'low',
      status: 'planned',
      customer_tier: 'pro',
      feedback_type: 'improvement',
      created_at: daysAgo(3),
    },
    {
      channel: 'discord',
      content: 'Local dev vs remote preview behavior is confusing. Warnings don\'t clearly explain what\'s different.',
      theme: 'workers',
      urgency: 'medium',
      status: 'open',
      customer_tier: 'standard',
      feedback_type: 'improvement',
      created_at: daysAgo(1),
    },
    {
      channel: 'community_forum',
      content: 'Is there a recommended pattern for handling auth across multiple Workers services?',
      theme: 'workers',
      urgency: 'low',
      status: 'open',
      customer_tier: 'pro',
      feedback_type: 'question',
      created_at: daysAgo(4),
    },
    {
      channel: 'github',
      content: 'D1 migrations worked locally, but applying them remotely failed without a clear error message.',
      theme: 'd1',
      urgency: 'high',
      status: 'in_progress',
      customer_tier: 'pro',
      feedback_type: 'bug',
      created_at: daysAgo(2),
    },
    {
      channel: 'support_ticket',
      content: 'Query performance drops noticeably when tables exceed a few thousand rows.',
      theme: 'd1',
      urgency: 'high',
      status: 'open',
      customer_tier: 'enterprise',
      feedback_type: 'bug',
      created_at: daysAgo(5),
    },
    {
      channel: 'discord',
      content: 'The wrangler.jsonc example for D1 bindings should be more prominent in the docs.',
      theme: 'd1',
      urgency: 'low',
      status: 'planned',
      customer_tier: 'standard',
      feedback_type: 'improvement',
      created_at: daysAgo(6),
    },
    {
      channel: 'community_forum',
      content: 'It would help to have a visual schema explorer for D1 tables.',
      theme: 'd1',
      urgency: 'medium',
      status: 'backlog',
      customer_tier: 'pro',
      feedback_type: 'improvement',
      created_at: daysAgo(3),
    },
    {
      channel: 'email',
      content: 'As a first-time user, I wasn\'t sure whether I needed a migrations folder or could run SQL directly.',
      theme: 'd1',
      urgency: 'medium',
      status: 'open',
      customer_tier: 'standard',
      feedback_type: 'docs',
      created_at: daysAgo(7),
    },
    {
      channel: 'support_ticket',
      content: 'Enabling a new managed ruleset caused legitimate checkout requests to be blocked, even after tuning sensitivity.',
      theme: 'waf',
      urgency: 'high',
      status: 'in_progress',
      customer_tier: 'enterprise',
      feedback_type: 'bug',
      created_at: daysAgo(1),
    },
    {
      channel: 'github',
      content: 'False positives increased significantly after the last rules update.',
      theme: 'waf',
      urgency: 'high',
      status: 'open',
      customer_tier: 'enterprise',
      feedback_type: 'bug',
      created_at: daysAgo(8),
    },
    {
      channel: 'community_forum',
      content: 'It\'s hard to understand why a request was blocked without digging through logs.',
      theme: 'waf',
      urgency: 'medium',
      status: 'planned',
      customer_tier: 'pro',
      feedback_type: 'improvement',
      created_at: daysAgo(4),
    },
    {
      channel: 'email',
      content: 'A preview mode before enforcing new WAF rules would reduce risk.',
      theme: 'waf',
      urgency: 'medium',
      status: 'backlog',
      customer_tier: 'enterprise',
      feedback_type: 'improvement',
      created_at: daysAgo(9),
    },
    {
      channel: 'support_ticket',
      content: 'WAF blocked all login traffic for ~10 minutes after a config change. This caused customer impact.',
      theme: 'waf',
      urgency: 'high',
      status: 'closed',
      customer_tier: 'enterprise',
      feedback_type: 'bug',
      created_at: daysAgo(10),
    },
    {
      channel: 'support_ticket',
      content: 'DNS propagation appears inconsistent across regions. Some users resolve the old IP for hours.',
      theme: 'dns',
      urgency: 'high',
      status: 'open',
      customer_tier: 'enterprise',
      feedback_type: 'bug',
      created_at: daysAgo(2),
    },
    {
      channel: 'github',
      content: 'Changes to DNS records sometimes take longer than expected to reflect in analytics.',
      theme: 'dns',
      urgency: 'medium',
      status: 'open',
      customer_tier: 'pro',
      feedback_type: 'bug',
      created_at: daysAgo(5),
    },
    {
      channel: 'email',
      content: 'DNS analytics could use better export options for weekly reporting.',
      theme: 'dns',
      urgency: 'low',
      status: 'planned',
      customer_tier: 'enterprise',
      feedback_type: 'improvement',
      created_at: daysAgo(11),
    },
    {
      channel: 'community_forum',
      content: 'It would be helpful to compare DNS query volume before and after changes.',
      theme: 'dns',
      urgency: 'medium',
      status: 'backlog',
      customer_tier: 'pro',
      feedback_type: 'improvement',
      created_at: daysAgo(6),
    },
    {
      channel: 'discord',
      content: 'The analytics dashboard is powerful but overwhelming. A simplified PM view would help.',
      theme: 'analytics',
      urgency: 'medium',
      status: 'planned',
      customer_tier: 'enterprise',
      feedback_type: 'improvement',
      created_at: daysAgo(3),
    },
    {
      channel: 'email',
      content: 'It\'s difficult to correlate traffic spikes with config changes.',
      theme: 'analytics',
      urgency: 'medium',
      status: 'open',
      customer_tier: 'pro',
      feedback_type: 'improvement',
      created_at: daysAgo(12),
    },
    {
      channel: 'community_forum',
      content: 'Is there a way to annotate analytics charts when changes are deployed?',
      theme: 'analytics',
      urgency: 'low',
      status: 'open',
      customer_tier: 'pro',
      feedback_type: 'question',
      created_at: daysAgo(7),
    },
    {
      channel: 'discord',
      content: 'Docs are thorough but hard to navigate when you\'re new to Cloudflare\'s ecosystem.',
      theme: 'docs',
      urgency: 'high',
      status: 'in_progress',
      customer_tier: 'standard',
      feedback_type: 'improvement',
      created_at: daysAgo(1),
    },
    {
      channel: 'community_forum',
      content: 'Examples often assume prior knowledge of Workers or edge concepts.',
      theme: 'docs',
      urgency: 'medium',
      status: 'open',
      customer_tier: 'standard',
      feedback_type: 'improvement',
      created_at: daysAgo(4),
    },
    {
      channel: 'email',
      content: 'A guided first Worker → add D1 → add AI tutorial would reduce onboarding time.',
      theme: 'docs',
      urgency: 'high',
      status: 'planned',
      customer_tier: 'pro',
      feedback_type: 'improvement',
      created_at: daysAgo(2),
    },
    {
      channel: 'github',
      content: 'Warnings during development should suggest concrete next steps.',
      theme: 'docs',
      urgency: 'medium',
      status: 'backlog',
      customer_tier: 'pro',
      feedback_type: 'improvement',
      created_at: daysAgo(13),
    },
  ];

  console.log('Inserting', samples.length, 'items...');
  
  for (const sample of samples) {
    try {
      await env.DB.prepare(
        'INSERT INTO feedback (channel, content, theme, urgency, status, customer_tier, feedback_type, created_at, metadata) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
      )
        .bind(
          sample.channel,
          sample.content,
          sample.theme,
          sample.urgency,
          sample.status,
          sample.customer_tier,
          sample.feedback_type,
          sample.created_at,
          '{}'
        )
        .run();
    } catch (err) {
      console.error('Error inserting sample:', err, sample);
    }
  }
  
  console.log('Seed complete!');
}

function getDashboardHTML() {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Feedback Dashboard</title>
  <style>
    /* v2.0 - Slack widget removed */
    * { margin: 0; padding: 0; box-sizing: border-box; }
    body {
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;
      background: #f5f5f5;
      padding: 2rem;
      color: #1f2937;
    }
    .container { max-width: 1400px; margin: 0 auto; }
    h1 { font-size: 2rem; margin-bottom: 0.5rem; color: #000; }
    .subtitle { color: #6b7280; margin-bottom: 2rem; }
    
    .controls {
      display: flex;
      gap: 1rem;
      margin-bottom: 2rem;
      flex-wrap: wrap;
    }
    button {
      padding: 0.75rem 1.5rem;
      background: #f38020;
      color: white;
      border: none;
      border-radius: 6px;
      cursor: pointer;
      font-size: 0.95rem;
      font-weight: 600;
      transition: all 0.2s;
    }
    button:hover { background: #d66d1a; }
    button.primary { background: #f38020; }
    button.primary:hover { background: #d66d1a; }
    button.secondary { background: #000; }
    button.secondary:hover { background: #333; }
    
    .kpi-grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(200px, 1fr));
      gap: 1rem;
      margin-bottom: 2rem;
    }
    .kpi-card {
      background: white;
      padding: 1.5rem;
      border-radius: 8px;
      box-shadow: 0 1px 3px rgba(0,0,0,0.1);
      border-left: 4px solid #f38020;
    }
    .kpi-value {
      font-size: 2.5rem;
      font-weight: bold;
      color: #f38020;
    }
    .kpi-label {
      color: #6b7280;
      font-size: 0.875rem;
      margin-top: 0.5rem;
    }
    
    .section {
      background: white;
      padding: 1.5rem;
      border-radius: 8px;
      box-shadow: 0 1px 3px rgba(0,0,0,0.1);
      margin-bottom: 2rem;
    }
    .section-title {
      font-size: 1.25rem;
      margin-bottom: 1rem;
      color: #1a202c;
    }
    
    table {
      width: 100%;
      border-collapse: collapse;
    }
    th {
      text-align: left;
      padding: 0.75rem;
      background: #f7fafc;
      font-weight: 600;
      font-size: 0.875rem;
      color: #4a5568;
      border-bottom: 2px solid #e2e8f0;
    }
    td {
      padding: 0.75rem;
      border-bottom: 1px solid #e2e8f0;
      font-size: 0.875rem;
    }
    tr:hover { background: #f7fafc; }
    
    .badge {
      display: inline-block;
      padding: 0.25rem 0.75rem;
      border-radius: 12px;
      font-size: 0.75rem;
      font-weight: 600;
    }
    .badge-high { background: #fed7d7; color: #c53030; }
    .badge-medium { background: #feebc8; color: #c05621; }
    .badge-low { background: #c6f6d5; color: #2f855a; }
    .badge-open { background: #bee3f8; color: #2c5282; }
    .badge-closed { background: #c6f6d5; color: #2f855a; }
    .badge-in_progress { background: #feebc8; color: #c05621; }
    .badge-testing { background: #e9d8fd; color: #6b46c1; }
    .badge-backlog { background: #e2e8f0; color: #4a5568; }
    
    .filters {
      display: flex;
      gap: 1rem;
      margin-bottom: 1rem;
      flex-wrap: wrap;
    }
    select, input {
      padding: 0.5rem;
      border: 1px solid #cbd5e0;
      border-radius: 4px;
      font-size: 0.875rem;
    }
    
    .chart-container {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(300px, 1fr));
      gap: 2rem;
      margin-bottom: 2rem;
    }
    .chart {
      background: white;
      padding: 1.5rem;
      border-radius: 8px;
      box-shadow: 0 1px 3px rgba(0,0,0,0.1);
    }
    .chart-title {
      font-weight: 600;
      margin-bottom: 1rem;
      color: #2d3748;
    }
    
    .bar {
      display: flex;
      align-items: center;
      margin-bottom: 0.5rem;
    }
    .bar-label {
      width: 100px;
      font-size: 0.875rem;
      color: #4a5568;
    }
    .bar-track {
      flex: 1;
      height: 24px;
      background: #edf2f7;
      border-radius: 4px;
      overflow: hidden;
      margin: 0 0.5rem;
    }
    .bar-fill {
      height: 100%;
      background: #f38020;
      transition: width 0.3s;
    }
    .bar-value {
      width: 40px;
      text-align: right;
      font-size: 0.875rem;
      font-weight: 600;
      color: #000;
    }
    
    .pie-chart {
      display: flex;
      gap: 2rem;
      align-items: center;
    }
    .pie-svg {
      width: 150px;
      height: 150px;
    }
    .pie-legend {
      flex: 1;
    }
    .pie-legend-item {
      display: flex;
      align-items: center;
      margin-bottom: 0.5rem;
      font-size: 0.875rem;
    }
    .pie-color {
      width: 16px;
      height: 16px;
      border-radius: 3px;
      margin-right: 0.5rem;
    }
    
    .theme-list {
      display: grid;
      gap: 0.5rem;
    }
    .theme-item {
      display: flex;
      justify-content: space-between;
      padding: 0.75rem;
      background: #f7fafc;
      border-radius: 4px;
    }
    .theme-name {
      font-weight: 500;
      color: #2d3748;
    }
    .theme-count {
      color: #4a5568;
      font-weight: 600;
    }
    
    .expand-btn {
      background: #e2e8f0;
      color: #2d3748;
      padding: 0.25rem 0.5rem;
      font-size: 0.75rem;
    }
    .expand-btn:hover { background: #cbd5e0; }
    
    .loading {
      text-align: center;
      padding: 3rem;
      color: #718096;
    }
    
    .truncate {
      max-width: 300px;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    
    .modal {
      display: none;
      position: fixed;
      top: 0;
      left: 0;
      width: 100%;
      height: 100%;
      background: rgba(0, 0, 0, 0.5);
      z-index: 1000;
      align-items: center;
      justify-content: center;
    }
    .modal.active { display: flex; }
    .modal-content {
      background: white;
      padding: 2rem;
      border-radius: 12px;
      max-width: 600px;
      max-height: 80vh;
      overflow-y: auto;
      position: relative;
      box-shadow: 0 20px 25px -5px rgba(0, 0, 0, 0.3);
    }
    .modal-close {
      position: absolute;
      top: 1rem;
      right: 1rem;
      background: #e2e8f0;
      border: none;
      width: 32px;
      height: 32px;
      border-radius: 50%;
      cursor: pointer;
      font-size: 1.25rem;
      line-height: 1;
    }
    .modal-close:hover { background: #cbd5e0; }
    
    .side-panel {
      position: fixed;
      top: 0;
      right: -500px;
      width: 500px;
      height: 100vh;
      background: white;
      box-shadow: -4px 0 12px rgba(0, 0, 0, 0.15);
      transition: right 0.3s ease;
      z-index: 1001;
      overflow-y: auto;
    }
    .side-panel.active { right: 0; }
    .side-panel-header {
      padding: 1.5rem;
      border-bottom: 2px solid #e5e7eb;
      display: flex;
      justify-content: space-between;
      align-items: center;
      background: #f38020;
      color: white;
    }
    .side-panel-content {
      padding: 1.5rem;
    }
    .side-panel-close {
      background: white;
      color: #f38020;
      border: none;
      width: 32px;
      height: 32px;
      border-radius: 50%;
      cursor: pointer;
      font-size: 1.25rem;
    }
    
    .ticket-link {
      color: #2563eb;
      text-decoration: none;
      font-weight: 600;
      font-family: monospace;
    }
    .ticket-link:hover {
      text-decoration: underline;
      color: #1d4ed8;
    }
    
    .status-actions {
      display: flex;
      align-items: center;
      gap: 0.5rem;
      margin-top: 1rem;
    }
    .status-btn {
      flex: 1;
      padding: 0.75rem 1rem;
      border: 2px solid #e5e7eb;
      background: #f3f4f6;
      color: #9ca3af;
      border-radius: 6px;
      cursor: pointer;
      font-size: 0.875rem;
      font-weight: 600;
      transition: all 0.2s;
      position: relative;
    }
    .status-btn:hover:not(.active) {
      background: #e5e7eb;
      border-color: #d1d5db;
    }
    .status-btn.active {
      background: #f38020;
      color: white;
      border-color: #f38020;
    }
    .status-btn.completed {
      background: white;
      color: #6b7280;
      border-color: #d1d5db;
    }
    .status-arrow {
      color: #d1d5db;
      font-size: 1.25rem;
      flex-shrink: 0;
    }
    
    .ai-insight-box {
      background: #fef3e7;
      padding: 1rem;
      border-radius: 8px;
      margin-top: 1rem;
      border-left: 4px solid #f38020;
    }
  </style>
</head>
<body>
  <div class="container">
    <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 0.5rem;">
      <h1>📊 Feedback Dashboard</h1>
      <button onclick="openSlackModal()" style="background: #4A154B; color: white; padding: 0.75rem 1.5rem; display: flex; align-items: center; gap: 0.5rem; font-size: 0.95rem;">
        <svg width="20" height="20" viewBox="0 0 24 24" fill="white"><path d="M6 15a2 2 0 0 1-2 2a2 2 0 0 1-2-2a2 2 0 0 1 2-2h2v2zm1 0a2 2 0 0 1 2-2a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2a2 2 0 0 1-2-2v-5zm2-8a2 2 0 0 1-2-2a2 2 0 0 1 2-2a2 2 0 0 1 2 2v2H9zm0 1a2 2 0 0 1 2 2a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2a2 2 0 0 1 2-2h5zm8 2a2 2 0 0 1 2-2a2 2 0 0 1 2 2a2 2 0 0 1-2 2h-2v-2zm-1 0a2 2 0 0 1-2 2a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2a2 2 0 0 1 2 2v5zm-2 8a2 2 0 0 1 2 2a2 2 0 0 1-2 2a2 2 0 0 1-2-2v-2h2zm0-1a2 2 0 0 1-2-2a2 2 0 0 1 2-2h5a2 2 0 0 1 2 2a2 2 0 0 1-2 2h-5z"/></svg>
        Daily Slack Digest
      </button>
    </div>
    <p class="subtitle">Real-time feedback analytics and triage</p>
    
    <div class="controls">
      <button class="primary" onclick="seedData()">🌱 Seed Sample Data</button>
      <button onclick="loadData()">🔄 Refresh</button>
    </div>
    
    <div class="kpi-grid" id="kpis">
      <div class="kpi-card">
        <div class="kpi-value" id="highSevCount">-</div>
        <div class="kpi-label">High Severity (7d)</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-value" id="totalCount">-</div>
        <div class="kpi-label">Total Feedback (7d)</div>
      </div>
    </div>
    
    <div class="section">
      <div class="section-title">🚨 Triage Queue (High Priority)</div>
      <table id="triageTable">
        <thead>
          <tr>
            <th>Date</th>
            <th>Product Area</th>
            <th>Source</th>
            <th>Severity</th>
            <th>Status</th>
            <th>Ticket</th>
            <th>Summary</th>
            <th></th>
          </tr>
        </thead>
        <tbody></tbody>
      </table>
    </div>
    
    <div class="chart-container">
      <div class="chart">
        <div class="chart-title">Feedback Volume</div>
        <div style="color: #718096; font-size: 0.75rem; margin-bottom: 1rem;">Last 7 days</div>
        <div id="volumeChart"></div>
      </div>
      
      <div class="chart">
        <div class="chart-title">Severity Distribution</div>
        <div style="color: #718096; font-size: 0.75rem; margin-bottom: 1rem;">Last 7 days</div>
        <div id="severityChart" class="pie-chart"></div>
      </div>
      
      <div class="chart">
        <div class="chart-title">Feedback by Product Area</div>
        <div style="color: #718096; font-size: 0.75rem; margin-bottom: 1rem;">Last 7 days</div>
        <div id="productChart"></div>
      </div>
    </div>
    
    <div class="section">
      <div class="section-title" style="display: flex; justify-content: space-between; align-items: center;">
        <span>🏷️ Top Themes</span>
        <button onclick="openInsightsModal()" style="background: #f38020; color: white; padding: 0.5rem 1rem; font-size: 0.875rem;">🤖 AI Insights</button>
      </div>
      <div id="themesList" class="theme-list"></div>
    </div>
    
    <div class="section">
      <div class="section-title">📋 All Feedback</div>
      <div class="filters">
        <select id="filterSeverity">
          <option value="">All Severities</option>
          <option value="high">High</option>
          <option value="medium">Medium</option>
          <option value="low">Low</option>
        </select>
        <select id="filterProduct">
          <option value="">All Products</option>
        </select>
        <select id="filterSource">
          <option value="">All Sources</option>
        </select>
        <select id="filterStatus">
          <option value="">All Statuses</option>
          <option value="open">Open</option>
          <option value="in_progress">In Progress</option>
          <option value="testing">Testing</option>
          <option value="closed">Closed</option>
        </select>
        <button onclick="applyFilters()">Apply Filters</button>
      </div>
      <table id="feedbackTable">
        <thead>
          <tr>
            <th>Date</th>
            <th>Product</th>
            <th>Source</th>
            <th>Severity</th>
            <th>Status</th>
            <th>Ticket</th>
            <th>Content</th>
            <th></th>
          </tr>
        </thead>
        <tbody></tbody>
      </table>
      <div style="display: flex; justify-content: space-between; align-items: center; margin-top: 1rem; padding: 1rem; background: #f7fafc; border-radius: 8px;">
        <div style="color: #718096; font-size: 0.875rem;">
          Showing <span id="pageInfo"></span>
        </div>
        <div style="display: flex; gap: 0.5rem;">
          <button onclick="previousPage()" id="prevBtn" style="padding: 0.5rem 1rem; font-size: 0.875rem;">← Previous</button>
          <button onclick="nextPage()" id="nextBtn" style="padding: 0.5rem 1rem; font-size: 0.875rem;">Next →</button>
        </div>
      </div>
    </div>
    
    <div id="insightsModal" class="modal">
      <div class="modal-content">
        <button class="modal-close" onclick="closeInsightsModal()">×</button>
        <h2 style="margin-bottom: 1rem; color: #f38020;">🤖 AI-Powered Insights</h2>
        <div id="insightsContent">Loading...</div>
      </div>
    </div>
    
    <div id="slackModal" class="modal">
      <div class="modal-content">
        <button class="modal-close" onclick="closeSlackModal()">×</button>
        <h2 style="margin-bottom: 1rem; display: flex; align-items: center; gap: 0.5rem;">
          <svg width="24" height="24" viewBox="0 0 24 24" fill="#4A154B"><path d="M6 15a2 2 0 0 1-2 2a2 2 0 0 1-2-2a2 2 0 0 1 2-2h2v2zm1 0a2 2 0 0 1 2-2a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2a2 2 0 0 1-2-2v-5zm2-8a2 2 0 0 1-2-2a2 2 0 0 1 2-2a2 2 0 0 1 2 2v2H9zm0 1a2 2 0 0 1 2 2a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2a2 2 0 0 1 2-2h5zm8 2a2 2 0 0 1 2-2a2 2 0 0 1 2 2a2 2 0 0 1-2 2h-2v-2zm-1 0a2 2 0 0 1-2 2a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2a2 2 0 0 1 2 2v5zm-2 8a2 2 0 0 1 2 2a2 2 0 0 1-2 2a2 2 0 0 1-2-2v-2h2zm0-1a2 2 0 0 1-2-2a2 2 0 0 1 2-2h5a2 2 0 0 1 2 2a2 2 0 0 1-2 2h-5z"/></svg>
          Daily Slack Digest
        </h2>
        <div id="slackContent">Loading...</div>
      </div>
    </div>
    
    <div id="feedbackPanel" class="side-panel">
      <div class="side-panel-header">
        <h3 id="panelTitle">Feedback Details</h3>
        <button class="side-panel-close" onclick="closeFeedbackPanel()">×</button>
      </div>
      <div class="side-panel-content" id="panelContent"></div>
    </div>
  </div>

  <script>
    let allItems = [];
    let filteredItems = [];
    let currentFeedbackId = null;
    let currentPage = 1;
    let itemsPerPage = 10;

    async function loadData() {
      try {
        const res = await fetch('/api/feedback');
        const data = await res.json();
        allItems = data.items || [];
        
        // Auto-create tickets for high severity items
        allItems.forEach(item => {
          if (item.severity === 'high' && !item.ticket_number) {
            item.ticket_number = generateTicketNumber(item.product_area);
          }
        });
        
        filteredItems = allItems;
        
        renderKPIs();
        renderTriageTable();
        renderCharts();
        renderThemes();
        renderFeedbackTable();
        populateFilters();
      } catch (err) {
        console.error('Error loading data:', err);
        alert('Error loading data: ' + err.message);
      }
    }

    function generateTicketNumber(product) {
      const prefix = product.toUpperCase().substring(0, 3);
      const num = Math.floor(Math.random() * 10000) + 1000;
      return prefix + '-' + num;
    }

    function renderKPIs() {
      const now = new Date();
      const sevenDaysAgo = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
      
      const recent = allItems.filter(item => new Date(item.created_at) >= sevenDaysAgo);
      const highSev = recent.filter(item => item.severity === 'high');
      
      document.getElementById('highSevCount').textContent = highSev.length;
      document.getElementById('totalCount').textContent = recent.length;
    }

    function renderTriageTable() {
      const highPriority = allItems.filter(item => 
        item.severity === 'high' || item.urgency === 'high'
      ).slice(0, 10);
      
      const tbody = document.querySelector('#triageTable tbody');
      const rows = highPriority.map(item => {
        const safeContent = escapeHtml(item.content);
        
        let ticketCell;
        if (item.ticket_number) {
          ticketCell = '<a href="https://jira.company.com/browse/' + item.ticket_number + '" class="ticket-link" target="_blank">' + item.ticket_number + '</a>';
        } else if (item.severity === 'medium' || item.severity === 'low') {
          ticketCell = '<button class="expand-btn" onclick="createTicketForItem(' + item.id + ')">Create Ticket</button>';
        } else {
          ticketCell = '-';
        }
        
        return '<tr>' +
          '<td>' + formatDate(item.created_at) + '</td>' +
          '<td>' + escapeHtml(item.product_area) + '</td>' +
          '<td>' + escapeHtml(item.source) + '</td>' +
          '<td>' + getSeverityBadge(item.severity) + '</td>' +
          '<td>' + getStatusBadge(item.status) + '</td>' +
          '<td>' + ticketCell + '</td>' +
          '<td class="truncate">' + safeContent + '</td>' +
          '<td><button class="expand-btn" onclick="openFeedbackPanel(' + item.id + ')">View</button></td>' +
        '</tr>';
      });
      tbody.innerHTML = rows.join('');
    }

    function renderCharts() {
      renderVolumeChart();
      renderSeverityPie();
      renderProductBars();
    }

    function renderVolumeChart() {
      const days = 7;
      const now = new Date();
      const sevenDaysAgo = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
      const counts = {};
      
      for (let i = 0; i < days; i++) {
        const date = new Date(now.getTime() - i * 24 * 60 * 60 * 1000);
        const key = date.toISOString().split('T')[0];
        counts[key] = 0;
      }
      
      const recentItems = allItems.filter(item => {
        const itemDate = new Date(item.created_at);
        return itemDate >= sevenDaysAgo;
      });
      
      recentItems.forEach(item => {
        try {
          const itemDate = new Date(item.created_at);
          const key = itemDate.toISOString().split('T')[0];
          if (counts[key] !== undefined) {
            counts[key]++;
          }
        } catch (e) {
          console.error('Date parsing error:', item.created_at);
        }
      });
      
      const maxCount = Math.max(...Object.values(counts), 1);
      const html = Object.entries(counts).reverse().map(([date, count]) => {
        const width = (count / maxCount) * 100;
        return '<div class="bar">' +
          '<div class="bar-label">' + date.slice(5) + '</div>' +
          '<div class="bar-track"><div class="bar-fill" style="width:' + width + '%"></div></div>' +
          '<div class="bar-value">' + count + '</div>' +
        '</div>';
      }).join('');
      
      document.getElementById('volumeChart').innerHTML = html;
    }

    function renderSeverityPie() {
      const now = new Date();
      const sevenDaysAgo = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
      
      const recentItems = allItems.filter(item => {
        const itemDate = new Date(item.created_at);
        return itemDate >= sevenDaysAgo;
      });
      
      const counts = { high: 0, medium: 0, low: 0 };
      recentItems.forEach(item => {
        const sev = item.severity || 'medium';
        counts[sev] = (counts[sev] || 0) + 1;
      });
      
      const total = Object.values(counts).reduce((a, b) => a + b, 0);
      if (total === 0) {
        document.getElementById('severityChart').innerHTML = '<div style="color: #718096; text-align: center;">No data for this period</div>';
        return;
      }
      
      const colors = { high: '#fc8181', medium: '#f6ad55', low: '#68d391' };
      
      let cumulativePercent = 0;
      const slices = Object.entries(counts).map(([severity, count]) => {
        const percent = (count / total) * 100;
        const startAngle = (cumulativePercent / 100) * 360;
        const endAngle = ((cumulativePercent + percent) / 100) * 360;
        cumulativePercent += percent;
        
        const x1 = 75 + 70 * Math.cos((startAngle - 90) * Math.PI / 180);
        const y1 = 75 + 70 * Math.sin((startAngle - 90) * Math.PI / 180);
        const x2 = 75 + 70 * Math.cos((endAngle - 90) * Math.PI / 180);
        const y2 = 75 + 70 * Math.sin((endAngle - 90) * Math.PI / 180);
        const largeArc = percent > 50 ? 1 : 0;
        
        return '<path d="M 75 75 L ' + x1 + ' ' + y1 + ' A 70 70 0 ' + largeArc + ' 1 ' + x2 + ' ' + y2 + ' Z" fill="' + colors[severity] + '"/>';
      }).join('');
      
      const legend = Object.entries(counts).map(([severity, count]) =>
        '<div class="pie-legend-item">' +
          '<div class="pie-color" style="background:' + colors[severity] + '"></div>' +
          '<span>' + severity + ': ' + count + '</span>' +
        '</div>'
      ).join('');
      
      document.getElementById('severityChart').innerHTML = 
        '<svg class="pie-svg" viewBox="0 0 150 150">' + slices + '</svg>' +
        '<div class="pie-legend">' + legend + '</div>';
    }

    function renderProductBars() {
      const now = new Date();
      const sevenDaysAgo = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
      
      const recentItems = allItems.filter(item => {
        const itemDate = new Date(item.created_at);
        return itemDate >= sevenDaysAgo;
      });
      
      const counts = {};
      recentItems.forEach(item => {
        const prod = item.product_area || 'unknown';
        counts[prod] = (counts[prod] || 0) + 1;
      });
      
      const sorted = Object.entries(counts).sort((a, b) => b[1] - a[1]);
      
      if (sorted.length === 0) {
        document.getElementById('productChart').innerHTML = '<div style="color: #718096; text-align: center;">No data for this period</div>';
        return;
      }
      
      const maxCount = Math.max(...Object.values(counts), 1);
      
      const html = sorted.map(([product, count]) => {
        const width = (count / maxCount) * 100;
        return '<div class="bar">' +
          '<div class="bar-label">' + product + '</div>' +
          '<div class="bar-track"><div class="bar-fill" style="width:' + width + '%"></div></div>' +
          '<div class="bar-value">' + count + '</div>' +
        '</div>';
      }).join('');
      
      document.getElementById('productChart').innerHTML = html;
    }

    function renderThemes() {
      const counts = {};
      allItems.forEach(item => {
        const theme = item.theme || 'unknown';
        counts[theme] = (counts[theme] || 0) + 1;
      });
      
      const sorted = Object.entries(counts).sort((a, b) => b[1] - a[1]).slice(0, 5);
      
      const html = sorted.map(([theme, count]) =>
        '<div class="theme-item">' +
          '<span class="theme-name">' + theme.replace(/_/g, ' ') + '</span>' +
          '<span class="theme-count">' + count + '</span>' +
        '</div>'
      ).join('');
      
      document.getElementById('themesList').innerHTML = html || '<div class="theme-item">No themes yet</div>';
    }

    function renderFeedbackTable() {
      const startIndex = (currentPage - 1) * itemsPerPage;
      const endIndex = startIndex + itemsPerPage;
      const paginatedItems = filteredItems.slice(startIndex, endIndex);
      
      const tbody = document.querySelector('#feedbackTable tbody');
      const rows = paginatedItems.map((item, idx) => {
        let ticketCell;
        if (item.ticket_number) {
          ticketCell = '<a href="https://jira.company.com/browse/' + item.ticket_number + '" class="ticket-link" target="_blank">' + item.ticket_number + '</a>';
        } else if (item.severity === 'medium' || item.severity === 'low') {
          ticketCell = '<button class="expand-btn" onclick="createTicketForItem(' + item.id + ')">Create Ticket</button>';
        } else {
          ticketCell = '-';
        }
        
        const safeContent = escapeHtml(item.content);
        
        return '<tr>' +
          '<td>' + formatDate(item.created_at) + '</td>' +
          '<td>' + escapeHtml(item.product_area) + '</td>' +
          '<td>' + escapeHtml(item.source) + '</td>' +
          '<td>' + getSeverityBadge(item.severity) + '</td>' +
          '<td>' + getStatusBadge(item.status) + '</td>' +
          '<td>' + ticketCell + '</td>' +
          '<td class="truncate">' + safeContent + '</td>' +
          '<td><button class="expand-btn" onclick="openFeedbackPanel(' + item.id + ')">View</button></td>' +
        '</tr>';
      });
      tbody.innerHTML = rows.join('');
      
      updatePaginationControls();
    }
    
    function updatePaginationControls() {
      const totalPages = Math.ceil(filteredItems.length / itemsPerPage);
      const startItem = ((currentPage - 1) * itemsPerPage) + 1;
      const endItem = Math.min(currentPage * itemsPerPage, filteredItems.length);
      
      document.getElementById('pageInfo').textContent = 
        startItem + '-' + endItem + ' of ' + filteredItems.length + ' items (Page ' + currentPage + ' of ' + totalPages + ')';
      
      document.getElementById('prevBtn').disabled = currentPage === 1;
      document.getElementById('nextBtn').disabled = currentPage >= totalPages;
    }
    
    function previousPage() {
      if (currentPage > 1) {
        currentPage--;
        renderFeedbackTable();
      }
    }
    
    function nextPage() {
      const totalPages = Math.ceil(filteredItems.length / itemsPerPage);
      if (currentPage < totalPages) {
        currentPage++;
        renderFeedbackTable();
      }
    }
    
    function escapeHtml(text) {
      if (!text) return '';
      const div = document.createElement('div');
      div.textContent = text;
      return div.innerHTML;
    }

    function populateFilters() {
      const products = [...new Set(allItems.map(i => i.product_area))];
      const sources = [...new Set(allItems.map(i => i.source))];
      
      document.getElementById('filterProduct').innerHTML = 
        '<option value="">All Products</option>' + 
        products.map(p => '<option value="' + p + '">' + p + '</option>').join('');
      
      document.getElementById('filterSource').innerHTML = 
        '<option value="">All Sources</option>' + 
        sources.map(s => '<option value="' + s + '">' + s + '</option>').join('');
    }

    function applyFilters() {
      const severity = document.getElementById('filterSeverity').value;
      const product = document.getElementById('filterProduct').value;
      const source = document.getElementById('filterSource').value;
      const status = document.getElementById('filterStatus').value;
      
      filteredItems = allItems.filter(item => {
        if (severity && item.severity !== severity) return false;
        if (product && item.product_area !== product) return false;
        if (source && item.source !== source) return false;
        if (status && item.status !== status) return false;
        return true;
      });
      
      currentPage = 1;
      renderFeedbackTable();
    }

    async function openFeedbackPanel(id) {
      currentFeedbackId = id;
      const item = allItems.find(i => i.id === id);
      if (!item) return;
      
      const panel = document.getElementById('feedbackPanel');
      const content = document.getElementById('panelContent');
      
      content.innerHTML = '<div style="color: #718096;">Loading AI insights...</div>';
      panel.classList.add('active');
      
      let aiInsight = 'Analyzing...';
      try {
        const res = await fetch('/api/analyze', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ id: item.id, content: item.content })
        });
        const data = await res.json();
        if (data.analysis) {
          aiInsight = '<div class="ai-insight-box">' +
            '<strong>AI Analysis:</strong><br>' +
            '<div style="margin-top: 0.5rem;">' +
            '<strong>Summary:</strong> ' + escapeHtml(data.analysis.summary) + '<br>' +
            '<strong>Suggested Action:</strong> ' + escapeHtml(data.analysis.suggested_action) + '<br>' +
            '<strong>Sentiment:</strong> ' + escapeHtml(data.analysis.sentiment) + '<br>' +
            '<strong>Actionable:</strong> ' + (data.analysis.actionable ? 'Yes' : 'No') +
            '</div></div>';
        }
      } catch (err) {
        aiInsight = '<div class="ai-insight-box">AI analysis unavailable</div>';
      }
      
      const isOpen = item.status === 'open';
      const isInProgress = item.status === 'in_progress';
      const isTesting = item.status === 'testing';
      const isClosed = item.status === 'closed';
      
      // Determine button states (completed, active, or pending)
      const statuses = ['open', 'in_progress', 'testing', 'closed'];
      const currentIndex = statuses.indexOf(item.status);
      
      const getButtonClass = (status, index) => {
        if (status === item.status) return 'status-btn active';
        if (index < currentIndex) return 'status-btn completed';
        return 'status-btn';
      };
      
      content.innerHTML = 
        '<div><strong>Product:</strong> ' + escapeHtml(item.product_area) + '</div>' +
        '<div style="margin-top: 0.5rem;"><strong>Source:</strong> ' + escapeHtml(item.source) + '</div>' +
        '<div style="margin-top: 0.5rem;"><strong>Severity:</strong> ' + getSeverityBadge(item.severity) + '</div>' +
        '<div style="margin-top: 0.5rem;"><strong>Created:</strong> ' + formatDate(item.created_at) + '</div>' +
        '<div style="margin-top: 1.5rem;"><strong>Update Status:</strong></div>' +
        '<div class="status-actions">' +
          '<button class="' + getButtonClass('open', 0) + '" onclick="updateStatus(' + id + ', &#39;open&#39;)">' + (isOpen ? '● ' : '') + 'Open</button>' +
          '<div class="status-arrow">→</div>' +
          '<button class="' + getButtonClass('in_progress', 1) + '" onclick="updateStatus(' + id + ', &#39;in_progress&#39;)">' + (isInProgress ? '● ' : '') + 'In Progress</button>' +
          '<div class="status-arrow">→</div>' +
          '<button class="' + getButtonClass('testing', 2) + '" onclick="updateStatus(' + id + ', &#39;testing&#39;)">' + (isTesting ? '● ' : '') + 'Testing</button>' +
          '<div class="status-arrow">→</div>' +
          '<button class="' + getButtonClass('closed', 3) + '" onclick="updateStatus(' + id + ', &#39;closed&#39;)">' + (isClosed ? '● ' : '') + 'Closed</button>' +
        '</div>' +
        '<div style="margin-top: 1.5rem;"><strong>Full Content:</strong></div>' +
        '<div style="margin-top: 0.5rem; padding: 1rem; background: #f7fafc; border-radius: 6px; line-height: 1.6;">' + escapeHtml(item.content) + '</div>' +
        aiInsight;
    }

    function closeFeedbackPanel() {
      document.getElementById('feedbackPanel').classList.remove('active');
    }

    function updateStatus(id, newStatus) {
      const item = allItems.find(i => i.id === id);
      if (item) {
        item.status = newStatus;
        openFeedbackPanel(id);
        renderFeedbackTable();
        renderTriageTable();
      }
    }

    async function openInsightsModal() {
      document.getElementById('insightsModal').classList.add('active');
      document.getElementById('insightsContent').innerHTML = '<div style="color: #718096;">🤖 Analyzing feedback with AI...</div>';
      await loadInsights();
    }

    function closeInsightsModal() {
      document.getElementById('insightsModal').classList.remove('active');
    }

    async function openSlackModal() {
      document.getElementById('slackModal').classList.add('active');
      document.getElementById('slackContent').innerHTML = '<div style="color: #718096;">Generating digest...</div>';
      await loadSlackDigest();
    }

    function closeSlackModal() {
      document.getElementById('slackModal').classList.remove('active');
    }

    function formatDate(dateStr) {
      const date = new Date(dateStr);
      return date.toLocaleDateString() + ' ' + date.toLocaleTimeString([], {hour: '2-digit', minute:'2-digit'});
    }

    function getSeverityBadge(severity) {
      return '<span class="badge badge-' + severity + '">' + severity + '</span>';
    }

    function getStatusBadge(status) {
      return '<span class="badge badge-' + status + '">' + status.replace(/_/g, ' ') + '</span>';
    }

    async function seedData() {
      try {
        await fetch('/api/seed', { method: 'POST' });
        await loadData();
      } catch (err) {
        console.error('Error seeding:', err);
      }
    }

    async function loadInsights() {
      try {
        const res = await fetch('/api/insights');
        const data = await res.json();
        const insights = data.insights;
        
        let html = '<div style="line-height: 1.8;">';
        html += '<div style="margin-bottom: 1.5rem;"><strong style="font-size: 1.1rem;">Top Issues:</strong><ul style="margin: 0.5rem 0; padding-left: 1.5rem;">';
        insights.top_issues.forEach(issue => {
          html += '<li style="margin: 0.25rem 0;">' + issue + '</li>';
        });
        html += '</ul></div>';
        
        if (insights.emerging_trends && insights.emerging_trends.length) {
          html += '<div style="margin-bottom: 1.5rem;"><strong style="font-size: 1.1rem;">Emerging Trends:</strong><ul style="margin: 0.5rem 0; padding-left: 1.5rem;">';
          insights.emerging_trends.forEach(trend => {
            html += '<li style="margin: 0.25rem 0;">' + trend + '</li>';
          });
          html += '</ul></div>';
        }
        
        html += '<div style="margin-bottom: 1.5rem;"><strong style="font-size: 1.1rem;">Recommended Actions:</strong><ul style="margin: 0.5rem 0; padding-left: 1.5rem;">';
        insights.recommended_actions.forEach(action => {
          html += '<li style="margin: 0.25rem 0;">' + action + '</li>';
        });
        html += '</ul></div>';
        html += '<div style="background: #fef3e7; padding: 1rem; border-radius: 8px; border-left: 4px solid #f38020;"><strong style="font-size: 1.1rem;">Customer Sentiment:</strong><p style="margin: 0.5rem 0 0 0;">' + insights.customer_sentiment + '</p></div>';
        html += '</div>';
        
        document.getElementById('insightsContent').innerHTML = html;
      } catch (err) {
        document.getElementById('insightsContent').innerHTML = '<div style="color: #c53030;">Error: ' + err.message + '</div>';
      }
    }

    async function loadSlackDigest() {
      try {
        const res = await fetch('/api/slack-digest', { method: 'POST' });
        const data = await res.json();
        const digest = data.digest;
        
        // Calculate stats
        const now = new Date();
        const yesterday = new Date(now.getTime() - 24 * 60 * 60 * 1000);
        const twoDaysAgo = new Date(now.getTime() - 48 * 60 * 60 * 1000);
        
        const last24h = allItems.filter(item => new Date(item.created_at) >= yesterday);
        const highSev = allItems.filter(item => item.severity === 'high' && item.status === 'open');
        const newToday = last24h.length;
        const resolvedYesterday = allItems.filter(item => item.status === 'closed' && new Date(item.created_at) >= yesterday).length;
        const inProgress = allItems.filter(item => item.status === 'in_progress').length;
        const urgentOlderThan48h = allItems.filter(item => 
          item.severity === 'high' && 
          item.status === 'open' && 
          new Date(item.created_at) < twoDaysAgo
        ).length;
        
        // Count high severity by product
        const highByProduct = {};
        highSev.forEach(item => {
          highByProduct[item.product_area] = (highByProduct[item.product_area] || 0) + 1;
        });
        const highSevBreakdown = Object.entries(highByProduct)
          .map(([prod, count]) => count + ' ' + prod)
          .join(', ');
        
        // Get top themes
        const themeCounts = {};
        last24h.forEach(item => {
          if (item.theme) {
            themeCounts[item.theme] = (themeCounts[item.theme] || 0) + 1;
          }
        });
        const topThemes = Object.entries(themeCounts)
          .sort((a, b) => b[1] - a[1])
          .slice(0, 3);
        
        let html = '<div style="line-height: 1.8;">';
        
        // Header
        html += '<div style="background: linear-gradient(135deg, #f38020 0%, #d66d1a 100%); color: white; padding: 1.5rem; border-radius: 8px; margin-bottom: 1.5rem; text-align: center;">';
        html += '<h3 style="margin: 0; font-size: 1.5rem;">🧠 Daily Feedback Summary</h3>';
        html += '<p style="margin: 0.5rem 0 0 0; opacity: 0.9; font-size: 0.875rem;">Last 24 hours</p>';
        html += '</div>';
        
        // Overview
        html += '<div style="background: white; border: 2px solid #e5e7eb; border-radius: 8px; padding: 1.25rem; margin-bottom: 1rem;">';
        html += '<h4 style="margin: 0 0 1rem 0; color: #000;">📊 Overview</h4>';
        html += '<div style="display: grid; grid-template-columns: 1fr 1fr; gap: 0.75rem; font-size: 0.875rem;">';
        html += '<div>• Total feedback: <strong>' + allItems.length + '</strong></div>';
        html += '<div>• High severity: <strong style="color: #dc2626;">' + highSev.length + '</strong></div>';
        html += '<div>• New today: <strong style="color: #f38020;">' + newToday + '</strong></div>';
        html += '<div>• In progress: <strong style="color: #f59e0b;">' + inProgress + '</strong></div>';
        html += '</div>';
        html += '</div>';
        
        // Urgent items
        html += '<div style="background: #fef2f2; border: 2px solid #fecaca; border-radius: 8px; padding: 1.25rem; margin-bottom: 1rem;">';
        html += '<h4 style="margin: 0 0 1rem 0; color: #dc2626;">🔥 Urgent / High Priority</h4>';
        html += '<div style="font-size: 0.875rem; line-height: 1.8;">';
        html += '<div>• <strong>' + highSev.length + '</strong> high-severity items open';
        if (highSevBreakdown) {
          html += ' (' + highSevBreakdown + ')';
        }
        html += '</div>';
        html += '<div>• ';
        if (urgentOlderThan48h > 0) {
          html += '⚠️ <strong style="color: #dc2626;">' + urgentOlderThan48h + '</strong> unresolved urgent items older than 48h';
        } else {
          html += '✅ No unresolved urgent items older than 48h';
        }
        html += '</div>';
        html += '</div>';
        html += '</div>';
        
        // Status changes
        html += '<div style="background: white; border: 2px solid #e5e7eb; border-radius: 8px; padding: 1.25rem; margin-bottom: 1rem;">';
        html += '<h4 style="margin: 0 0 1rem 0; color: #000;">📈 Status Changes</h4>';
        html += '<div style="font-size: 0.875rem; line-height: 1.8;">';
        html += '<div>• ✅ Resolved yesterday: <strong>' + resolvedYesterday + '</strong></div>';
        html += '<div>• 🟡 In progress: <strong>' + inProgress + '</strong></div>';
        html += '<div>• 🆕 Newly opened today: <strong>' + newToday + '</strong></div>';
        html += '</div>';
        html += '</div>';
        
        // Key themes
        html += '<div style="background: #fef3e7; border: 2px solid #fed7aa; border-radius: 8px; padding: 1.25rem; margin-bottom: 1rem;">';
        html += '<h4 style="margin: 0 0 1rem 0; color: #f38020;">🎯 Key Themes (Last 24h)</h4>';
        html += '<div style="font-size: 0.875rem; line-height: 1.8;">';
        if (topThemes.length > 0) {
          topThemes.forEach(([theme, count]) => {
            html += '<div>• ' + theme.replace(/_/g, ' ') + ' – <strong>' + count + '</strong> mentions</div>';
          });
        } else {
          html += '<div>• No clear themes in last 24h</div>';
        }
        html += '</div>';
        html += '</div>';
        
        // Tickets & Actions
        const ticketsCreated = highSev.filter(item => item.ticket_number).length;
        html += '<div style="background: white; border: 2px solid #e5e7eb; border-radius: 8px; padding: 1.25rem; margin-bottom: 1rem;">';
        html += '<h4 style="margin: 0 0 1rem 0; color: #000;">🧾 Tickets & Actions</h4>';
        html += '<div style="font-size: 0.875rem; line-height: 1.8;">';
        html += '<div>• <strong>' + ticketsCreated + '</strong> tickets auto-created for high severity</div>';
        html += '<div>• ' + (urgentOlderThan48h > 0 ? '⚠️ <strong>' + urgentOlderThan48h + '</strong> items need escalation' : '✅ No escalations required') + '</div>';
        html += '</div>';
        html += '</div>';
        
        // CTA
        html += '<div style="text-align: center; margin-top: 1.5rem;">';
        html += '<a href="https://feedback-dashboard.vanda-denisha.workers.dev" target="_blank" style="display: inline-block; background: #f38020; color: white; padding: 0.875rem 1.5rem; border-radius: 6px; text-decoration: none; font-weight: 600;">👉 View Full Dashboard</a>';
        html += '</div>';
        
        html += '</div>';
        
        document.getElementById('slackContent').innerHTML = html;
      } catch (err) {
        document.getElementById('slackContent').innerHTML = '<div style="color: #dc2626;">Error: ' + err.message + '</div>';
      }
    }

    async function createTicketForItem(id) {
      const item = allItems.find(i => i.id === id);
      if (!item) return;
      
      const ticketNum = generateTicketNumber(item.product_area);
      item.ticket_number = ticketNum;
      renderFeedbackTable();
      
      alert('✓ Ticket created: ' + ticketNum);
    }

    loadData();
  </script>
</body>
</html>`;
}