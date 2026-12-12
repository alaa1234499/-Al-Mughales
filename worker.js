/**
 * مساعد المغلس — Cloudflare Worker + Workers AI
 * تحسين الأداء: بث مباشر للإجابة، وسياق المستشفى عند الحاجة فقط، وذاكرة مؤقتة قصيرة.
 * لا يقرأ أي سجلات مرضى أو بيانات شخصية.
 */
const MODEL = '@cf/google/gemma-4-26b-a4b-it';
const MAX_MESSAGE_CHARS = 3000;
const MAX_HISTORY_TURNS = 6;
const MAX_HISTORY_MESSAGE_CHARS = 1000;
const RATE_WINDOW_MS = 60 * 60 * 1000;
const MAX_REQUESTS_PER_WINDOW = 30;
const HOSPITAL_CACHE_TTL_MS = 60 * 1000;
const buckets = new Map();
let hospitalCache = { doctors: null, doctorsExpiresAt: 0, pharmacy: null, pharmacyExpiresAt: 0 };

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Cache-Control': 'no-store, no-transform'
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
    signal: AbortSignal.timeout(5000)
  });
  if (!res.ok) throw new Error(`Supabase ${table}: ${res.status}`);
  return res.json();
}

async function getHospitalContext(env, message) {
  const wantsDoctors = /(الطبيب|الأطباء|دكتور|دكاترة|طبيبة|اسماء الأطباء|أسماء الأطباء|من الطبيب|أي دكتور)/i.test(message);
  const wantsPharmacy = /(الصيدلي|الصيدلية|دواء|أدوية|العلاج المتوفر|متوفر|المخزون|سعر الدواء|كم سعر)/i.test(message);
  const context = {
    hospital: 'مستشفى المغلس التخصصي',
    departments: {
      'الباطنية': ['باطنية عامة', 'غدد صماء وسكري', 'جهاز هضمي'],
      'الجراحة': ['جراحة عامة', 'جراحة عظام', 'جراحة تجميل'],
      'الأطفال': ['أطفال وحديثي ولادة', 'تغذية أطفال'],
      'القلب': ['أمراض القلب', 'قسطرة قلبية']
    },
    booking: 'الحجز يتم من واجهة الموقع الحالية باختيار القسم والتخصص والطبيب والتاريخ والوقت ثم إدخال بيانات المريض.'
  };

  // لا نستعلم عن جدول الأطباء إلا عند السؤال عن الأطباء، ولا عن الصيدلية إلا عند السؤال عنها.
  const tasks = [];
  if (wantsDoctors) {
    tasks.push((async () => {
      if (hospitalCache.doctors && Date.now() < hospitalCache.doctorsExpiresAt) return hospitalCache.doctors;
      const rows = await supabaseGet(env, 'doctors', 'id,name,specialty,department,is_active', '&is_active=eq.true&order=name.asc&limit=50');
      const value = rows.map(d => ({ name: d.name, specialty: d.specialty ?? null, department: d.department ?? null }));
      hospitalCache.doctors = value;
      hospitalCache.doctorsExpiresAt = Date.now() + HOSPITAL_CACHE_TTL_MS;
      return value;
    })().then(value => { context.doctors = value; context.data_status = { ...(context.data_status || {}), doctors: 'available' }; })
      .catch(() => { context.doctors = null; context.data_status = { ...(context.data_status || {}), doctors: 'temporarily_unavailable' }; }));
  }
  if (wantsPharmacy) {
    tasks.push((async () => {
      if (hospitalCache.pharmacy && Date.now() < hospitalCache.pharmacyExpiresAt) return hospitalCache.pharmacy;
      const rows = await supabaseGet(env, 'pharmacy_inventory', 'med_name,unit,quantity,price', '&quantity=gt.0&order=med_name.asc&limit=50');
      const value = rows.map(x => ({ name: x.med_name, unit: x.unit ?? 'حبة', available: Number(x.quantity ?? 0), price: x.price ?? null }));
      hospitalCache.pharmacy = value;
      hospitalCache.pharmacyExpiresAt = Date.now() + HOSPITAL_CACHE_TTL_MS;
      return value;
    })().then(value => { context.pharmacy = value; context.data_status = { ...(context.data_status || {}), pharmacy: 'available' }; })
      .catch(() => { context.pharmacy = null; context.data_status = { ...(context.data_status || {}), pharmacy: 'temporarily_unavailable' }; }));
  }
  await Promise.all(tasks);
  return context;
}

function needsHospitalData(message) {
  return /(المستشفى|مستشفى|المغلس|الطبيب|الأطباء|دكتور|دكاترة|طبيبة|قسم|الأقسام|التخصص|التخصصات|الصيدلي|الصيدلية|دواء موجود|متوفر|المخزون|سعر الدواء|الحجز|احجز|موعد|مواعيد|العيادة)/i.test(message);
}

function normalizeHistory(rawHistory, currentMessage) {
  if (!Array.isArray(rawHistory)) return [];
  const cleaned = rawHistory.slice(-MAX_HISTORY_TURNS * 2).map(item => ({
    role: item?.role === 'assistant' ? 'assistant' : 'user',
    content: cleanText(item?.content, MAX_HISTORY_MESSAGE_CHARS)
  })).filter(item => item.content);

  // الواجهات القديمة قد ترسل السؤال الحالي ضمن history؛ نحذفه كي لا يتكرر.
  while (cleaned.length && cleaned[cleaned.length - 1].role === 'user' && cleaned[cleaned.length - 1].content === currentMessage) cleaned.pop();
  const result = cleaned.slice(-MAX_HISTORY_TURNS * 2);
  while (result.length && result[0].role === 'assistant') result.shift();
  return result;
}

function systemPrompt(context, mode, hospitalRelevant) {
  const healthMode = mode === 'health';
  const hospitalData = hospitalRelevant
    ? `\nبيانات المستشفى ذات الصلة:\n${JSON.stringify(context)}`
    : '\nلا حاجة إلى بيانات المستشفى لهذا السؤال. لا تذكرها من تلقاء نفسك.';
  return `أنت «مساعد المغلس»، مساعد ذكاء اصطناعي عام في موقع مستشفى المغلس التخصصي.

الأسلوب والفهم:
- ساعد في مختلف المجالات: التعليم والبرمجة والعلوم والرياضيات والتقنية والكتابة والأسئلة اليومية، إضافة إلى معلومات المستشفى.
- افهم العربية الفصحى واللهجات، خصوصًا اليمنية، حتى مع الأخطاء الإملائية والاختصارات.
- أجب بلغة المستخدم ولهجته بشكل طبيعي ومهذب، دون تصنّع.
- افهم المتابعات والضمائر بالاعتماد على سجل المحادثة. لا تطلب إعادة معلومات سبق ذكرها.
- أجب مباشرة: السؤال البسيط بإجابة قصيرة، والطلب التعليمي أو المعقد بشرح منظم وأمثلة.
- لا تكرر الترحيب أو السؤال، ولا تطل المقدمة. لا تكرر الفكرة نفسها بصيغ متعددة.
- لا تخترع معلومات أو مصادر. صرّح بوضوح عندما لا تعرف أو عندما تحتاج المعلومة إلى تحقق حديث.
- لا تدّعِ تصفح الإنترنت أو تنفيذ إجراءات داخل الموقع.

الخصوصية والمستشفى:
- استخدم بيانات المستشفى المرفقة فقط للأسئلة المتعلقة به. لا تخترع طبيبًا أو تخصصًا أو سعرًا أو مخزونًا.
- إذا كانت بيانات الأطباء أو الصيدلية غير متاحة، قل إنها غير متاحة مؤقتًا ولا تخمّن.
- لا تطلب ولا تكشف بيانات المرضى أو سجلاتهم أو أرقامهم. لا تملك صلاحية الوصول إلى ملفات المرضى.
- لا تدّعِ إنشاء حجز أو تعديله أو إلغاءه؛ اشرح خطوات استخدام واجهة الموقع فقط.

السلامة الصحية:
- لا تشخّص تشخيصًا مؤكدًا ولا تصف جرعات أو علاجًا شخصيًا. قدّم تثقيفًا عامًا فقط.
- عند وجود علامات طوارئ محتملة، وجّه لطلب المساعدة الطبية العاجلة ولا تطمئن المستخدم بشكل مضلل.
${healthMode ? '\nهذه واجهة التثقيف الصحي؛ أعط الأولوية للأسئلة الصحية، ويمكنك الإجابة عن سؤال عام بإيجاز إذا كان خارج الصحة.' : ''}${hospitalData}`;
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
    const mode = body?.mode === 'health' ? 'health' : 'general';
    const history = normalizeHistory(body?.history, message);
    const hospitalRelevant = needsHospitalData(message);

    // الأسئلة العامة لا تنتظر Supabase إطلاقًا. نستدعيه فقط عند الحاجة للمستشفى.
    let context = null;
    if (hospitalRelevant) {
      try { context = await getHospitalContext(env, message); }
      catch (_) {
        context = {
          hospital: 'مستشفى المغلس التخصصي', departments: {}, doctors: null, pharmacy: null,
          data_status: { doctors: 'temporarily_unavailable', pharmacy: 'temporarily_unavailable' },
          booking: 'الحجز يتم من واجهة الموقع الحالية.'
        };
      }
    }

    try {
      const stream = await env.AI.run(MODEL, {
        messages: [
          { role: 'system', content: systemPrompt(context, mode, hospitalRelevant) },
          ...history,
          { role: 'user', content: message }
        ],
        max_tokens: 650,
        temperature: 0.5,
        top_p: 0.9,
        stream: true
      });

      if (stream instanceof ReadableStream) {
        return new Response(stream, {
          status: 200,
          headers: {
            ...corsHeaders,
            'Content-Type': 'text/event-stream; charset=utf-8',
            'X-Accel-Buffering': 'no'
          }
        });
      }

      // توافق احتياطي إذا أعاد مزود النموذج استجابة غير متدفقة.
      const rawAnswer = stream?.response || stream?.choices?.[0]?.message?.content || stream?.result?.response;
      const answer = cleanText(rawAnswer, 9000);
      if (!answer) return json({ error: 'لم يصل رد واضح من المساعد. أعد المحاولة.' }, 502);
      return json({ answer, model: 'Gemma 4 26B', mode });
    } catch (error) {
      const messageText = String(error?.message || '');
      const status = /rate|limit|quota|capacity|neurons|billing/i.test(messageText) ? 429 : 503;
      const userMessage = status === 429
        ? 'وصل المساعد إلى حد الاستخدام المجاني المتاح حاليًا. جرّب لاحقًا بعد تجدد الحصة.'
        : 'المساعد مشغول أو غير متاح مؤقتًا. انتظر قليلًا ثم أعد المحاولة.';
      return json({ error: userMessage }, status);
    }
  }
};
