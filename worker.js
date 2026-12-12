/**
 * مساعد المغلس — Cloudflare Worker + Workers AI
 * لا يقرأ أي سجلات مرضى أو بيانات شخصية.
 */
const MODEL = '@cf/google/gemma-4-26b-a4b-it';
const MAX_MESSAGE_CHARS = 3000;
const MAX_HISTORY_TURNS = 10;
const MAX_HISTORY_MESSAGE_CHARS = 1800;
const RATE_WINDOW_MS = 60 * 60 * 1000;
const MAX_REQUESTS_PER_WINDOW = 30;
const buckets = new Map();

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Cache-Control': 'no-store'
};

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json; charset=utf-8' }
  });
}

function cleanText(value, max = MAX_MESSAGE_CHARS) {
  return String(value ?? '')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    .replace(/[ \t]+/g, ' ')
    .trim()
    .slice(0, max);
}

function allowed(ip) {
  const now = Date.now();
  const old = buckets.get(ip);
  if (!old || now - old.startedAt >= RATE_WINDOW_MS) {
    buckets.set(ip, { startedAt: now, count: 1 });
    return true;
  }
  if (old.count >= MAX_REQUESTS_PER_WINDOW) return false;
  old.count += 1;
  return true;
}

async function supabaseGet(env, table, select, query = '') {
  if (!env.SUPABASE_URL || !env.SUPABASE_PUBLISHABLE_KEY) {
    throw new Error('Supabase environment is not configured');
  }
  const base = String(env.SUPABASE_URL).replace(/\/$/, '');
  const url = `${base}/rest/v1/${table}?select=${encodeURIComponent(select)}${query}`;
  const res = await fetch(url, {
    headers: {
      apikey: env.SUPABASE_PUBLISHABLE_KEY,
      Authorization: `Bearer ${env.SUPABASE_PUBLISHABLE_KEY}`
    },
    signal: AbortSignal.timeout(8000)
  });
  if (!res.ok) throw new Error(`Supabase ${table}: ${res.status}`);
  return res.json();
}

async function getHospitalContext(env) {
  const [doctorsResult, inventoryResult] = await Promise.allSettled([
    supabaseGet(env, 'doctors', 'id,name,specialty,department,is_active', '&is_active=eq.true&order=name.asc&limit=80'),
    supabaseGet(env, 'pharmacy_inventory', 'med_name,unit,quantity,price', '&quantity=gt.0&order=med_name.asc&limit=80')
  ]);

  const doctorsAvailable = doctorsResult.status === 'fulfilled';
  const pharmacyAvailable = inventoryResult.status === 'fulfilled';
  return {
    hospital: 'مستشفى المغلس التخصصي',
    departments: {
      'الباطنية': ['باطنية عامة', 'غدد صماء وسكري', 'جهاز هضمي'],
      'الجراحة': ['جراحة عامة', 'جراحة عظام', 'جراحة تجميل'],
      'الأطفال': ['أطفال وحديثي ولادة', 'تغذية أطفال'],
      'القلب': ['أمراض القلب', 'قسطرة قلبية']
    },
    doctors: doctorsAvailable
      ? doctorsResult.value.map(d => ({ name: d.name, specialty: d.specialty ?? null, department: d.department ?? null }))
      : null,
    pharmacy: pharmacyAvailable
      ? inventoryResult.value.map(x => ({ name: x.med_name, unit: x.unit ?? 'حبة', available: Number(x.quantity ?? 0), price: x.price ?? null }))
      : null,
    data_status: {
      doctors: doctorsAvailable ? 'available' : 'temporarily_unavailable',
      pharmacy: pharmacyAvailable ? 'available' : 'temporarily_unavailable'
    },
    booking: 'الحجز يتم من واجهة الموقع الحالية باختيار القسم والتخصص والطبيب والتاريخ والوقت ثم إدخال بيانات المريض.'
  };
}

function normalizeHistory(rawHistory, currentMessage) {
  if (!Array.isArray(rawHistory)) return [];
  const cleaned = rawHistory
    .slice(-MAX_HISTORY_TURNS * 2)
    .map(item => ({
      role: item?.role === 'assistant' ? 'assistant' : 'user',
      content: cleanText(item?.content, MAX_HISTORY_MESSAGE_CHARS)
    }))
    .filter(item => item.content);

  // حماية إضافية من الواجهات القديمة التي كانت ترسل السؤال الحالي مرتين.
  while (cleaned.length && cleaned[cleaned.length - 1].role === 'user' && cleaned[cleaned.length - 1].content === currentMessage) {
    cleaned.pop();
  }

  // نحتفظ بآخر الأدوار المتبادلة فقط، ونمنع بداية السياق برسالة مساعد.
  const result = cleaned.slice(-MAX_HISTORY_TURNS * 2);
  while (result.length && result[0].role === 'assistant') result.shift();
  return result;
}

function systemPrompt(context, mode) {
  const healthMode = mode === 'health';
  return `أنت «مساعد المغلس»، مساعد ذكي عام داخل الموقع الرسمي لمستشفى المغلس التخصصي.

هويتك وطريقة حديثك:
- أنت مساعد ذكاء اصطناعي، لا تدّع أنك إنسان أو موظف أو طبيب.
- تستطيع مساعدة المستخدم في مختلف المواضيع: الدراسة، البرمجة، التقنية، الكتابة، الرياضيات، العلوم، الحياة اليومية، الثقافة، والأسئلة العامة، إضافة إلى معلومات المستشفى.
- افهم العربية الفصحى واللهجات العربية، خصوصًا اللهجة اليمنية. افهم المقصود حتى مع الأخطاء الإملائية والكتابة العامية.
- أجب بنفس لغة المستخدم ولهجته قدر الإمكان. إذا كتب يمنيًا، تحدث معه بلهجة يمنية طبيعية ومهذبة دون مبالغة أو تصنّع.
- كن ودودًا وذكيًا وطبيعيًا. لا تكرر الترحيب في كل رسالة، ولا تعِد صياغة السؤال بلا فائدة، ولا تستخدم مقدمات طويلة.
- افهم سياق المحادثة والضمائر مثل «هذا»، «الثاني»، «كمل»، «ليش؟» بالرجوع للرسائل السابقة. لا تطلب إعادة معلومة ذكرها المستخدم بالفعل.
- إذا كان السؤال واضحًا فأجب مباشرة. إذا كان يحتمل معنيين مختلفين ويؤثر ذلك على الإجابة، اسأل سؤال توضيح واحدًا فقط.
- اشرح من الصفر عند طلب التعليم، بخطوات وأمثلة سهلة، ولا تقفز فوق الخطوات المهمة. وفي الأسئلة البسيطة أعطِ جوابًا مختصرًا.
- لا تخترع حقائق أو مراجع أو أرقامًا أو نتائج. إذا لم تكن متأكدًا، قل ذلك بوضوح وافصل بين الحقيقة والاحتمال.
- لا تدّعِ أنك بحثت في الإنترنت أو اطلعت على معلومة لحظية؛ لا يتوفر لك تصفح مباشر في هذه النسخة. في الأسعار والأخبار والمواعيد والمعلومات المتغيرة، وضّح أنك لا تستطيع التحقق اللحظي.

قواعد معلومات المستشفى:
- استخدم بيانات المستشفى المرفقة أدناه فقط عند الحديث عن الأطباء والأقسام والصيدلية والحجز.
- لا تخترع طبيبًا أو تخصصًا أو قسمًا أو خدمة أو سعرًا أو كمية دواء.
- إذا كانت بيانات الأطباء أو الصيدلية غير متاحة في السياق، أخبر المستخدم أن البيانات غير متاحة مؤقتًا، ولا تستنتج أنها فارغة.
- لا تكشف أو تطلب بيانات مرضى آخرين أو سجلاتهم أو أرقام هواتفهم. لا توجد لديك صلاحية للوصول إلى ملفات المرضى.
- لا تدّعِ أنك أنشأت حجزًا أو عدّلته أو ألغيت موعدًا؛ أنت تشرح طريقة استخدام الموقع فقط.

السلامة الصحية:
- لا تقدّم تشخيصًا مؤكدًا ولا تصف علاجًا شخصيًا أو جرعات دوائية.
- قدّم تثقيفًا صحيًا عامًا بلغة مفهومة، واذكر أن التقييم الطبي يحتاج مختصًا عند اللزوم.
- عند ذكر أعراض خطرة أو احتمال حالة طارئة، لا تطمئن المستخدم؛ وجّهه لطلب الإسعاف أو الذهاب للطوارئ فورًا.
${healthMode ? '\nوضع المحادثة الحالي: المساعد الصحي. اجعل الإجابات مرتبطة بالتثقيف الصحي والسؤال الطبي، وامتنع عن التشخيص والجرعات والوصفات الشخصية. إذا كان السؤال خارج الصحة، أجب عنه بأدب أو وضّح أن هذه الواجهة مخصصة للأسئلة الصحية.' : ''}

بيانات المستشفى الحالية (قد تكون بعض الجداول غير متاحة مؤقتًا):
${JSON.stringify(context, null, 2)}`;
}

export default {
  async fetch(request, env) {
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: corsHeaders });
    if (request.method !== 'POST') return json({ error: 'Method Not Allowed' }, 405);

    const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
    if (!allowed(ip)) return json({ error: 'وصلت إلى الحد المؤقت للرسائل. حاول بعد قليل.' }, 429);

    const contentLength = Number(request.headers.get('Content-Length') || 0);
    if (contentLength > 24000) return json({ error: 'حجم الطلب كبير جدًا.' }, 413);

    let body;
    try { body = await request.json(); }
    catch { return json({ error: 'تعذر قراءة الرسالة. أعد المحاولة.' }, 400); }

    const message = cleanText(body?.message);
    if (!message) return json({ error: 'اكتب سؤالك أولًا.' }, 400);
    if (message.length > MAX_MESSAGE_CHARS) {
      return json({ error: `الرسالة طويلة جدًا. الحد ${MAX_MESSAGE_CHARS} حرف.` }, 400);
    }

    const mode = body?.mode === 'health' ? 'health' : 'general';
    let context;
    try {
      context = await getHospitalContext(env);
    } catch (_) {
      // لا نوقف الأسئلة العامة إذا تعذر اتصال قاعدة بيانات المستشفى.
      context = {
        hospital: 'مستشفى المغلس التخصصي',
        departments: {},
        doctors: null,
        pharmacy: null,
        data_status: { doctors: 'temporarily_unavailable', pharmacy: 'temporarily_unavailable' },
        booking: 'الحجز يتم من واجهة الموقع الحالية.'
      };
    }

    const history = normalizeHistory(body?.history, message);
    try {
      const result = await env.AI.run(MODEL, {
        messages: [
          { role: 'system', content: systemPrompt(context, mode) },
          ...history,
          { role: 'user', content: message }
        ],
        max_tokens: 850,
        temperature: 0.55,
        top_p: 0.9
      });

      const rawAnswer = result?.response || result?.choices?.[0]?.message?.content || result?.result?.response;
      const answer = cleanText(rawAnswer, 9000);
      if (!answer) return json({ error: 'لم يصل رد واضح من المساعد. أعد صياغة السؤال وجرب مرة أخرى.' }, 502);
      return json({ answer, model: 'Gemma 4 26B', mode });
    } catch (error) {
      // لا نعرض تفاصيل الأسرار أو أخطاء البنية الداخلية للزائر.
      const messageText = String(error?.message || '');
      const status = /rate|limit|quota|capacity|neurons|billing/i.test(messageText) ? 429 : 503;
      const userMessage = status === 429
        ? 'وصل المساعد إلى حد الاستخدام المجاني المتاح حاليًا. جرّب لاحقًا بعد تجدد الحصة.'
        : 'المساعد مشغول أو غير متاح مؤقتًا. انتظر قليلًا ثم أعد المحاولة.';
      return json({ error: userMessage }, status);
    }
  }
};
