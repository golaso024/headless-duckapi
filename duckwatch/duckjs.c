// duckjs.c — мост QuickJS <-> host для duckai.js.
// Режимы: -DBUILD_CLI (linux-пруф, fetch через curl) и -DBUILD_JNI (libduckjs.so).
// Протокол: все строки JS<->host — base64. Запросы fetch стекаются в JS-массив
// __pending, хост вынимает их функцией __pollB64(), отвечает __fetchResolve().

#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <pthread.h>
#include <unistd.h>
#include <time.h>

#include "quickjs.h"

// ---- glue: чистый JS, выполняется до загрузки модуля ----
static const char *GLUE =
"var __B='ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';"
"var __T=function(){var t=new Uint8Array(128);var B64='ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';for(var i=0;i<64;i++)t[B64.charCodeAt(i)]=i;return t;}();"
"function b64d(s){s=String(s);var n=s.length;while(n>0&&s.charAt(n-1)==='=')n--;"
"var bytes=new Uint8Array((n/4)*3+3);var j=0;"
"for(var i=0;i<n;i+=4){var a=__T[s.charCodeAt(i)&127],b=__T[s.charCodeAt(i+1)&127],"
"c=(i+2<n)?__T[s.charCodeAt(i+2)&127]:0,dd=(i+3<n)?__T[s.charCodeAt(i+3)&127]:0;"
"var v=(a<<18)|(b<<12)|(c<<6)|dd;"
"bytes[j++]=(v>>16)&255;if(i+2<n)bytes[j++]=(v>>8)&255;if(i+3<n)bytes[j++]=v&255;}"
"return utf8FromBytes(bytes.subarray(0,j));}"
"function utf8FromBytes(b){var parts=[];var chunk=[];var CH=32768;var i=0;"
"while(i<b.length){var c=b[i];var ch;"
"if(c<0x80){ch=c;i+=1;}"
"else if(c<0xe0){ch=((c&31)<<6)|(b[i+1]&63);i+=2;}"
"else if(c<0xf0){ch=((c&15)<<12)|((b[i+1]&63)<<6)|(b[i+2]&63);i+=3;}"
"else{var cp=((c&7)<<18)|((b[i+1]&63)<<12)|((b[i+2]&63)<<6)|(b[i+3]&63);i+=4;"
"chunk.push(0xd800+((cp-0x10000)>>10));chunk.push(0xdc00+((cp-0x10000)&0x3ff));"
"if(chunk.length>=CH){parts.push(String.fromCharCode.apply(null,chunk));chunk=[];}continue;}"
"chunk.push(ch);"
"if(chunk.length>=CH){parts.push(String.fromCharCode.apply(null,chunk));chunk=[];}}"
"if(chunk.length)parts.push(String.fromCharCode.apply(null,chunk));"
"return parts.join('');}"
"function b64encStr(s){s=String(s);var bytes=[];for(var i=0;i<s.length;i++){var c=s.charCodeAt(i);"
"if(c<0x80)bytes.push(c);else if(c<0x800)bytes.push(0xc0|(c>>6),0x80|(c&63));"
"else if(c>=0xd800&&c<0xdc00&&i+1<s.length){var c2=s.charCodeAt(++i);"
"var cp=0x10000+((c&0x3ff)<<10)+(c2&0x3ff);bytes.push(0xf0|(cp>>18),0x80|((cp>>12)&63),0x80|((cp>>6)&63),0x80|(cp&63));}"
"else bytes.push(0xe0|(c>>12),0x80|((c>>6)&63),0x80|(c&63));}"
"var out='';for(i=0;i<bytes.length;i+=3){var b0=bytes[i],b1=i+1<bytes.length?bytes[i+1]:0,b2=i+2<bytes.length?bytes[i+2]:0;"
"out+=__B[b0>>2]+__B[((b0&3)<<4)|(b1>>4)]+(i+1<bytes.length?__B[((b1&15)<<2)|(b2>>6)]:'=')+(i+2<bytes.length?__B[b2&63]:'=');}"
"return out;}"
"var __pending=[];var __fetches={};var __fetchSeq=0;var __result;var __error;"
"function __hostFetch(url,opts){opts=opts||{};var id=++__fetchSeq;"
"var h={};var oh=opts.headers||{};for(var k in oh){var v=oh[k];h[k]=Array.isArray(v)?v.join(', '):String(v);}"
"__pending.push({id:id,urlB:b64encStr(url),methodB:b64encStr(opts.method||'GET'),"
"headersB:b64encStr(JSON.stringify(h)),bodyB:b64encStr(opts.body==null?'':String(opts.body))});"
"return new Promise(function(resolve,reject){__fetches[id]={resolve:resolve,reject:reject};});}"
"globalThis.fetch=__hostFetch;"
"function __mkRes(status,headersJson,bodyStr){var headers=JSON.parse(headersJson||'{}');"
"var chunks=[bodyStr];var pos=0;"
"var it={next:function(){return pos<chunks.length?Promise.resolve({value:chunks[pos++],done:false}):Promise.resolve({value:undefined,done:true});}};"
"it[Symbol.asyncIterator]=function(){return this;};"
"return {ok:status>=200&&status<300,status:status,"
"headers:{get:function(n){var v=headers[String(n).toLowerCase()];return v===undefined?null:v;}},"
"body:it,text:function(){return Promise.resolve(bodyStr);},json:function(){return Promise.resolve(JSON.parse(bodyStr));}};}"
"function __fetchResolve(id,status,headersB,bodyB,errB){var f=__fetches[id];if(!f)return;delete __fetches[id];"
"if(errB){f.reject(new Error(b64d(errB)));return;}"
"f.resolve(__mkRes(status,b64d(headersB),b64d(bodyB)));}"
// быстрый путь: тело уже лежит строкой в globalThis.__rawBody (JS_NewStringLen),
// без гонки 3.7-МБ бандла через base64-литерал в JS_Eval
"function __fetchResolveRaw(id,status,headersB,errB){var f=__fetches[id];if(!f)return;delete __fetches[id];"
"var body=globalThis.__rawBody;globalThis.__rawBody=undefined;"
"if(errB){f.reject(new Error(b64d(errB)));return;}"
"f.resolve(__mkRes(status,b64d(headersB),body==null?'':body));}"
// реальный setTimeout: очередь таймеров, хост тикает их между итерациями
// (паузы ретраев 418/429 в duckai.js: sleep(500*(attempt+1)) и т.п.)
"var __timers=[];var __timerSeq=0;"
"globalThis.setTimeout=function(fn,ms){ms=(typeof ms==='number'&&isFinite(ms)&&ms>0)?ms:0;var id=++__timerSeq;"
"__timers.push({id:id,due:Date.now()+ms,fn:fn});return id;};"
"globalThis.clearTimeout=function(id){for(var i=0;i<__timers.length;i++){if(__timers[i].id===id){__timers.splice(i,1);break;}}};"
"globalThis.setInterval=function(){return 0;};globalThis.clearInterval=function(){};"
"function __tickTimers(){var now=Date.now();var ran=0;"
"for(var i=0;i<__timers.length;){var t=__timers[i];"
"if(t.due<=now){__timers.splice(i,1);ran++;try{if(typeof t.fn==='function')t.fn();}catch(e){}}else i++;}"
"return ran;}"
"function __nextTimerIn(){if(!__timers.length)return -1;var now=Date.now(),m=Infinity;"
"for(var i=0;i<__timers.length;i++){var dd=__timers[i].due-now;if(dd<m)m=dd;}return m<0?0:m;}"
"globalThis.SharedArrayBuffer=globalThis.SharedArrayBuffer||globalThis.ArrayBuffer;"
"function __pollB64(){var px=__pending.splice(0,__pending.length);var out=[];"
"for(var i=0;i<px.length;i++){var r=px[i];out.push(r.id+'|'+r.urlB+'|'+r.methodB+'|'+r.headersB+'|'+r.bodyB);}"
"return b64encStr(out.join('\\n'));}"
"function __run(optsB64){var o=JSON.parse(b64d(optsB64));o.fetchFn=__hostFetch;"
"if(!o.store&&o.seedCache&&typeof o.seedCache==='object'){"
"var mem=Object.assign({},o.seedCache);delete o.seedCache;"
"o.store={get:function(k){return Promise.resolve(Object.prototype.hasOwnProperty.call(mem,k)?mem[k]:null);},"
"set:function(k,v){if(v==null)delete mem[k];else mem[k]=v;"
"return __hostFetch('https://duckwatch.local/__store__',{method:'POST',"
"headers:{'content-type':'application/json'},body:JSON.stringify({k:k,v:v==null?null:v})}).catch(function(){});}};}"
"duckai.chat(o).then(function(r){__result=r;},function(e){__error=String((e&&e.message)||e);});}"
"function __resultB64(){"
"if(globalThis.__result!==undefined)return b64encStr(JSON.stringify({ok:true,value:globalThis.__result}));"
"if(globalThis.__error!==undefined)return b64encStr(JSON.stringify({ok:false,error:String(globalThis.__error)}));"
"return '';}"
"function __done(){return (globalThis.__result!==undefined||globalThis.__error!==undefined)?1:0;}"
;

// ---- base64 C ----
static const char *CB64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
static char *b64enc(const unsigned char *in, size_t n) {
    size_t outn = ((n + 2) / 3) * 4;
    char *out = malloc(outn + 1);
    size_t i, j = 0;
    for (i = 0; i < n; i += 3) {
        unsigned b0 = in[i], b1 = i + 1 < n ? in[i + 1] : 0, b2 = i + 2 < n ? in[i + 2] : 0;
        out[j++] = CB64[b0 >> 2];
        out[j++] = CB64[((b0 & 3) << 4) | (b1 >> 4)];
        out[j++] = i + 1 < n ? CB64[((b1 & 15) << 2) | (b2 >> 6)] : '=';
        out[j++] = i + 2 < n ? CB64[b2 & 63] : '=';
    }
    out[j] = 0;
    return out;
}
static int b64val(char c) {
    if (c == '=') return 0;
    const char *p = strchr(CB64, c);
    if (!p || !c) return -1;
    return (int)(p - CB64);
}
static unsigned char *b64dec(const char *in, size_t *outn) {
    size_t n = strlen(in);
    if (!n) { unsigned char *e = calloc(1, 1); *outn = 0; return e; }
    while (n && in[n - 1] == '=') n--;
    if (n < 2) return NULL; // валидное base64 минимум 2 значащих символа
    unsigned char *out = malloc((n / 4) * 3 + 3);
    size_t j = 0;
    for (size_t i = 0; i < n; i += 4) {
        int a = b64val(in[i]), b = i + 1 < n ? b64val(in[i + 1]) : 0,
            c = i + 2 < n ? b64val(in[i + 2]) : 0, d = i + 3 < n ? b64val(in[i + 3]) : 0;
        if (a < 0 || b < 0 || c < 0 || d < 0) { free(out); return NULL; }
        unsigned v = ((unsigned)a << 18) | ((unsigned)b << 12) | ((unsigned)c << 6) | (unsigned)d;
        out[j++] = (v >> 16) & 255;
        if (i + 2 < n) out[j++] = (v >> 8) & 255;
        if (i + 3 < n) out[j++] = v & 255;
    }
    *outn = j;
    return out;
}

// ---- состояние ----
typedef struct {
    JSRuntime *rt;
    JSContext *ctx;
    pthread_mutex_t lock;
} Duck;

static void pump(Duck *d) {
    JSContext *c1;
    for (;;) {
        int r = JS_ExecutePendingJob(d->rt, &c1);
        if (r <= 0) break;
    }
}

// console.log/warn/error -> stderr (отладка моста)
static JSValue js_log(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    for (int i = 0; i < argc; i++) {
        const char *s = JS_ToCString(ctx, argv[i]);
        if (s) { fprintf(stderr, "[js] %s\n", s); JS_FreeCString(ctx, s); }
    }
    return JS_UNDEFINED;
}

static void report_js_error(Duck *d, const char *where) {
    JSValue e = JS_GetException(d->ctx);
    const char *m = JS_ToCString(d->ctx, e);
    fprintf(stderr, "[bridge] %s: %s\n", where, m ? m : "?");
    if (m) JS_FreeCString(d->ctx, m);
    JSValue st = JS_GetPropertyStr(d->ctx, e, "stack");
    if (!JS_IsUndefined(st) && !JS_IsException(st)) {
        const char *sm = JS_ToCString(d->ctx, st);
        if (sm) { fprintf(stderr, "%s\n", sm); JS_FreeCString(d->ctx, sm); }
        JS_FreeValue(d->ctx, st);
    }
    JS_FreeValue(d->ctx, e);
}

// выполнить JS, вернуть строковый результат (malloc) или NULL
static char *eval_str(Duck *d, const char *code) {
    JSValue r = JS_Eval(d->ctx, code, strlen(code), "<bridge>", JS_EVAL_TYPE_GLOBAL);
    char *out = NULL;
    if (JS_IsException(r)) {
        report_js_error(d, "eval error");
    } else if (!JS_IsUndefined(r) && !JS_IsNull(r)) {
        size_t n;
        const char *s = JS_ToCStringLen(d->ctx, &n, r);
        if (s) { out = malloc(n + 1); memcpy(out, s, n + 1); JS_FreeCString(d->ctx, s); }
    }
    JS_FreeValue(d->ctx, r);
    pump(d);
    return out;
}

static Duck *duck_new(void) {
    Duck *d = calloc(1, sizeof(Duck));
    d->rt = JS_NewRuntime();
    JS_SetMemoryLimit(d->rt, 512 * 1024 * 1024);
    JS_SetMaxStackSize(d->rt, 2048 * 1024);
    d->ctx = JS_NewContext(d->rt);
    pthread_mutex_init(&d->lock, NULL);
    // логи в stderr
    JSValue global0 = JS_GetGlobalObject(d->ctx);
    JSValue logfn = JS_NewCFunction(d->ctx, js_log, "__log", 1);
    JS_SetPropertyStr(d->ctx, global0, "__logfn", logfn);
    const char *lg = "globalThis.console=globalThis.console||{};console.warn=console.error=console.info=console.log=function(){try{__logfn(Array.prototype.map.call(arguments,String).join(' '))}catch(e){}}";
    JSValue lge = JS_Eval(d->ctx, lg, strlen(lg), "<logglue>", JS_EVAL_TYPE_GLOBAL);
    if (JS_IsException(lge)) report_js_error(d, "log glue");
    JS_FreeValue(d->ctx, lge);
    JS_FreeValue(d->ctx, global0);
    JSValue g = JS_Eval(d->ctx, GLUE, strlen(GLUE), "<glue>", JS_EVAL_TYPE_GLOBAL);
    if (JS_IsException(g)) report_js_error(d, "glue error");
    JS_FreeValue(d->ctx, g);
    return d;
}

// загрузчик модулей: свой модуль отдаём, всё остальное отклоняем
// (node:http2 -> ядро само падает на fetchFn)
static JSModuleDef *g_top_module = NULL;
static const char *g_top_name = "<duckai.js>";
static JSModuleDef *mod_loader(JSContext *ctx, const char *name, void *opaque) {
    (void)opaque;
    if (g_top_module && strcmp(name, g_top_name) == 0) return g_top_module;
    JS_ThrowReferenceError(ctx, "module '%s' is not available in this runtime", name);
    return NULL;
}

static int duck_load_module(Duck *d, const char *src, size_t srclen) {
    g_top_module = NULL;
    JS_SetModuleLoaderFunc(d->rt, NULL, mod_loader, d);
    JSValue ret = JS_Eval(d->ctx, src, srclen, g_top_name, JS_EVAL_TYPE_MODULE);
    if (JS_IsException(ret)) {
        report_js_error(d, "module error");
        JS_FreeValue(d->ctx, ret);
        return -1;
    }
    // JS_Eval(MODULE) возвращает module-значение (JS_TAG_MODULE) — запоминаем
    if (JS_VALUE_GET_TAG(ret) == JS_TAG_MODULE)
        g_top_module = (JSModuleDef *)JS_VALUE_GET_PTR(ret);
    JS_FreeValue(d->ctx, ret);
    pump(d);
    // namespace получаем через динамический import того же модуля
    char *r1 = eval_str(d,
        "import('<duckai.js>').then(function(N){globalThis.duckai=N;globalThis.__modok=1;},"
        "function(e){globalThis.__moderr=String(e&&e.message||e);});");
    free(r1);
    pump(d);
    char *dbg = eval_str(d, "(globalThis.__modok?1:0)+''");
    int ok = dbg && strcmp(dbg, "1") == 0;
    free(dbg);
    if (!ok) {
        char *er = eval_str(d, "String(globalThis.__moderr||'namespace missing')");
        fprintf(stderr, "[bridge] namespace load failed: %s\n", er ? er : "?");
        free(er);
        return -1;
    }
    return 0;
}

static char *eval_b64_result(Duck *d, const char *js) {
    char *b64 = eval_str(d, js);
    if (!b64 || !*b64) { free(b64); return NULL; }
    size_t n;
    unsigned char *raw = b64dec(b64, &n);
    free(b64);
    if (!raw) return NULL;
    raw = realloc(raw, n + 1);
    raw[n] = 0;
    return (char *)raw;
}

// быстрый путь resolve: тело кладём строкой через JS_NewStringLen (без base64
// внутри JS_Eval), заголовки/ошибка — маленькие, остаются b64
static void resolve_fetch_raw(Duck *d, int id, int status,
                              const char *headers_b64, const char *err_b64,
                              const char *body, size_t bodylen) {
    JSValue g = JS_GetGlobalObject(d->ctx);
    JS_SetPropertyStr(d->ctx, g, "__rawBody",
                      (body && bodylen) ? JS_NewStringLen(d->ctx, body, bodylen) : JS_UNDEFINED);
    JS_FreeValue(d->ctx, g);
    const char *eb = err_b64 ? err_b64 : "";
    char *code = malloc(strlen(headers_b64) + strlen(eb) + 64);
    snprintf(code, strlen(headers_b64) + strlen(eb) + 64,
             "__fetchResolveRaw(%d,%d,\"%s\",\"%s\")", id, status, headers_b64, eb);
    char *r = eval_str(d, code);
    free(r);
    free(code);
}

#ifdef BUILD_JNI
#include <jni.h>

static Duck *getDuck(JNIEnv *env, jlong h) { (void)env; return (Duck *)(intptr_t)h; }

JNIEXPORT jlong JNICALL
Java_com_golaso_duckwatch_DuckJS_nativeCreate(JNIEnv *env, jclass cls) {
    (void)env; (void)cls;
    return (jlong)(intptr_t)duck_new();
}

JNIEXPORT jstring JNICALL
Java_com_golaso_duckwatch_DuckJS_nativeLoadModule(JNIEnv *env, jclass cls, jlong h, jbyteArray src) {
    (void)cls;
    Duck *d = getDuck(env, h);
    jsize n = (*env)->GetArrayLength(env, src);
    jbyte *b = (*env)->GetByteArrayElements(env, src, NULL);
    pthread_mutex_lock(&d->lock);
    int r = duck_load_module(d, (const char *)b, (size_t)n);
    pump(d);
    pthread_mutex_unlock(&d->lock);
    (*env)->ReleaseByteArrayElements(env, src, b, JNI_ABORT);
    return (*env)->NewStringUTF(env, r == 0 ? "OK" : "FAIL");
}

JNIEXPORT jstring JNICALL
Java_com_golaso_duckwatch_DuckJS_nativePoll(JNIEnv *env, jclass cls, jlong h) {
    (void)cls;
    Duck *d = getDuck(env, h);
    pthread_mutex_lock(&d->lock);
    char *tk = eval_str(d, "__tickTimers()");
    free(tk);
    char *b64 = eval_str(d, "__pollB64()");
    pump(d);
    pthread_mutex_unlock(&d->lock);
    if (!b64) b64 = strdup("");
    jstring s = (*env)->NewStringUTF(env, b64);
    free(b64);
    return s;
}

JNIEXPORT void JNICALL
Java_com_golaso_duckwatch_DuckJS_nativeRun(JNIEnv *env, jclass cls, jlong h, jstring optsB64) {
    (void)cls;
    Duck *d = getDuck(env, h);
    const char *o = (*env)->GetStringUTFChars(env, optsB64, NULL);
    pthread_mutex_lock(&d->lock);
    char *code = malloc(strlen(o) + 64);
    snprintf(code, strlen(o) + 64, "__run(\"%s\")", o);
    char *r = eval_str(d, code);
    free(r); free(code);
    pthread_mutex_unlock(&d->lock);
    (*env)->ReleaseStringUTFChars(env, optsB64, o);
}

JNIEXPORT void JNICALL
Java_com_golaso_duckwatch_DuckJS_nativeResolve(JNIEnv *env, jclass cls, jlong h,
        jint id, jint status, jstring headersB64, jstring bodyB64, jstring errB64) {
    (void)cls;
    Duck *d = getDuck(env, h);
    const char *hb = (*env)->GetStringUTFChars(env, headersB64, NULL);
    const char *bb = (*env)->GetStringUTFChars(env, bodyB64, NULL);
    const char *eb = errB64 ? (*env)->GetStringUTFChars(env, errB64, NULL) : "";
    pthread_mutex_lock(&d->lock);
    size_t rn = 0;
    unsigned char *raw = b64dec(bb, &rn); // b64 на JNI-границе: модифицированный UTF-8 jstring портит эмодзи
    resolve_fetch_raw(d, (int)id, (int)status, hb, eb, (const char *)raw, raw ? rn : 0);
    free(raw);
    pthread_mutex_unlock(&d->lock);
    (*env)->ReleaseStringUTFChars(env, headersB64, hb);
    (*env)->ReleaseStringUTFChars(env, bodyB64, bb);
    if (errB64) (*env)->ReleaseStringUTFChars(env, errB64, eb);
}

JNIEXPORT jstring JNICALL
Java_com_golaso_duckwatch_DuckJS_nativeResult(JNIEnv *env, jclass cls, jlong h) {
    (void)cls;
    Duck *d = getDuck(env, h);
    pthread_mutex_lock(&d->lock);
    char *b64 = eval_str(d, "__resultB64()");
    pthread_mutex_unlock(&d->lock);
    if (!b64) b64 = strdup("");
    jstring s = (*env)->NewStringUTF(env, b64);
    free(b64);
    return s;
}

JNIEXPORT jint JNICALL
Java_com_golaso_duckwatch_DuckJS_nativeDone(JNIEnv *env, jclass cls, jlong h) {
    (void)cls;
    Duck *d = getDuck(env, h);
    pthread_mutex_lock(&d->lock);
    char *r = eval_str(d, "__done()");
    pthread_mutex_unlock(&d->lock);
    int v = r ? atoi(r) : 0;
    free(r);
    return (jint)v;
}
#endif // BUILD_JNI

#ifdef BUILD_CLI
#include <curl/curl.h>

typedef struct { char *data; size_t len; } Mem;

static size_t wcb(void *p, size_t sz, size_t nm, void *ud) {
    Mem *m = ud;
    m->data = realloc(m->data, m->len + sz * nm + 1);
    memcpy(m->data + m->len, p, sz * nm);
    m->len += sz * nm;
    m->data[m->len] = 0;
    return sz * nm;
}
static size_t hcb(void *p, size_t sz, size_t nm, void *ud) {
    Mem *m = ud;
    size_t total = sz * nm;
    if (total > 5 && strncasecmp(p, "HTTP/", 5) == 0) m->len = 0; // новый блок после redirect
    m->data = realloc(m->data, m->len + total + 1);
    memcpy(m->data + m->len, p, total);
    m->len += total;
    m->data[m->len] = 0;
    return total;
}

// один fetch через libcurl (тело целиком, SSE буферизуем)
static void do_curl(const char *url, const char *method, const char *headers_json,
                    const char *body, int *status, char **headers_b64, char **body_b64, char **err) {
    CURL *c = curl_easy_init();
    Mem resp = {0}, hdr = {0};
    struct curl_slist *hl = NULL;
    char curl_err[CURL_ERROR_SIZE] = {0};
    *status = 0;

    // headers_json: {"k":"v",...}
    const char *p = headers_json;
    while (p && *p) {
        const char *k1 = strchr(p, '"');
        if (!k1) break;
        const char *k2 = strchr(k1 + 1, '"');
        if (!k2) break;
        const char *c1 = strchr(k2 + 1, ':');
        if (!c1) break;
        const char *v1 = strchr(c1, '"');
        if (!v1) break;
        // значение до кавычки, не экранированной
        const char *q = v1 + 1;
        while (*q && (*q != '"' || q[-1] == '\\')) q++;
        const char *v2 = q;
        size_t kn = k2 - k1 - 1, vn = v2 - v1 - 1;
        if (kn < 128 && vn < 8192) {
            char *h = malloc(kn + vn * 2 + 8);
            memcpy(h, k1 + 1, kn);
            size_t w = kn;
            h[w++] = ':'; h[w++] = ' ';
            // значение: разворачиваем экранированные кавычки и бэкслеши
            for (const char *q = v1 + 1; q < v2; q++) {
                if (*q == '\\' && (q + 1 < v2) && (q[1] == '"' || q[1] == '\\')) { q++; }
                h[w++] = *q;
            }
            h[w] = 0;
            hl = curl_slist_append(hl, h);
            if (getenv("DK_DUMP")) fprintf(stderr, "[sl] %s\n", h);
            free(h);
        }
        p = v2 + 1;
        if (*p != ',') break;
        p++;
    }

    curl_easy_setopt(c, CURLOPT_URL, url);
    curl_easy_setopt(c, CURLOPT_CUSTOMREQUEST, method && *method ? method : "GET");
    if (hl) curl_easy_setopt(c, CURLOPT_HTTPHEADER, hl);
    if (body && *body) {
        curl_easy_setopt(c, CURLOPT_POSTFIELDSIZE_LARGE, (curl_off_t)strlen(body));
        curl_easy_setopt(c, CURLOPT_COPYPOSTFIELDS, body);
    }
    curl_easy_setopt(c, CURLOPT_HTTP_VERSION, CURL_HTTP_VERSION_2_0);
    curl_easy_setopt(c, CURLOPT_TIMEOUT, 120L);
    curl_easy_setopt(c, CURLOPT_FOLLOWLOCATION, 1L);
    curl_easy_setopt(c, CURLOPT_WRITEFUNCTION, wcb);
    curl_easy_setopt(c, CURLOPT_WRITEDATA, &resp);
    curl_easy_setopt(c, CURLOPT_HEADERFUNCTION, hcb);
    curl_easy_setopt(c, CURLOPT_HEADERDATA, &hdr);
    curl_easy_setopt(c, CURLOPT_ERRORBUFFER, curl_err);
    if (getenv("DK_DUMP")) {
        FILE *vf = fopen("/home/z/my-project/android-build/tmp/curl_verbose.txt", "ab");
        if (vf) { curl_easy_setopt(c, CURLOPT_VERBOSE, 1L); curl_easy_setopt(c, CURLOPT_STDERR, vf); }
    }
    CURLcode rc = curl_easy_perform(c);
    if (rc != CURLE_OK) {
        *err = strdup(curl_err[0] ? curl_err : curl_easy_strerror(rc));
    } else {
        long code = 0;
        curl_easy_getinfo(c, CURLINFO_RESPONSE_CODE, &code);
        *status = (int)code;
    }

    // заголовки -> JSON (упрощённый: "k":"v", значения без экранирования кавычек)
    char *hj = malloc(hdr.len * 2 + 16);
    size_t j = 0;
    hj[j++] = '{';
    char *save = NULL;
    for (char *line = strtok_r(hdr.data ? hdr.data : "\n", "\n", &save); line; line = strtok_r(NULL, "\n", &save)) {
        char *cc = strstr(line, ": ");
        if (!cc || cc == line) continue;
        *cc = 0;
        char *kend = cc - 1;
        while (kend > line && (*kend == '\r' || *kend == ' ')) *kend-- = 0;
        if (kend < line || !*line) continue;
        char *v = cc + 2;
        size_t vl = strlen(v);
        while (vl && (v[vl - 1] == '\r' || v[vl - 1] == '\n')) v[--vl] = 0;
        if (j > 1) hj[j++] = ',';
        hj[j++] = '"';
        for (char *qq = line; *qq && j < hdr.len + 8; qq++) hj[j++] = *qq; // имена без кавычек
        hj[j++] = '"';
        hj[j++] = ':';
        hj[j++] = '"';
        for (char *qq = v; *qq && j < hdr.len + 8; qq++) {
            if (*qq == '"' || *qq == '\\') hj[j++] = '\\';
            hj[j++] = *qq;
        }
        hj[j++] = '"';
    }
    hj[j++] = '}';
    hj[j] = 0;
    *headers_b64 = b64enc((const unsigned char *)hj, j);
    *body_b64 = resp.data ? b64enc((const unsigned char *)resp.data, resp.len) : strdup("");
    free(hj);
    free(resp.data);
    free(hdr.data);
    curl_slist_free_all(hl);
    curl_easy_cleanup(c);
}

// разбор строчных записей: id|urlB|methodB|headersB|bodyB (b64 не содержит '|' и '\n')
static void process_requests(Duck *d, const char *flat) {
    char *data = strdup(flat);
    char *save = NULL;
    for (char *line = strtok_r(data, "\n", &save); line; line = strtok_r(NULL, "\n", &save)) {
        // 4 разделителя '|'
        char *p1 = strchr(line, '|'); if (!p1) continue;
        char *p2 = strchr(p1 + 1, '|'); if (!p2) continue;
        char *p3 = strchr(p2 + 1, '|'); if (!p3) continue;
        char *p4 = strchr(p3 + 1, '|'); if (!p4) continue;
        *p1 = 0; *p2 = 0; *p3 = 0; *p4 = 0;
        int id = atoi(line);
        const char *ub = p1 + 1, *mb = p2 + 1, *hb = p3 + 1, *bb = p4 + 1;

        size_t un, mn, hn, bn;
        char *url = (char *)b64dec(ub, &un);
        char *method = (char *)b64dec(mb, &mn);
        char *hjson = (char *)b64dec(hb, &hn);
        char *body = (char *)b64dec(bb, &bn);
        if (!url || !method || !hjson || !body) {
            fprintf(stderr, "[req] id=%d b64 decode fail\n", id);
            free(url); free(method); free(hjson); free(body);
            continue;
        }
        if (un) url[un] = 0; if (mn) method[mn] = 0; if (hn) hjson[hn] = 0; if (bn) body[bn] = 0;

        int status = 0;
        char *hresp_b64 = NULL, *bresp_b64 = NULL, *err = NULL;
        fprintf(stderr, "[req] id=%d %s %s bodylen=%zu\n", id, method, url, bn);
        if (getenv("DK_DUMP")) fprintf(stderr, "[hjson] %s\n", hjson);
        do_curl(url, method, hjson, body, &status, &hresp_b64, &bresp_b64, &err);
        fprintf(stderr, "[resp] id=%d status=%d err=%s bodyB64len=%zu\n", id, status, err ? err : "-", bresp_b64 ? strlen(bresp_b64) : 0);
        if (getenv("DK_DUMP")) {
            size_t dn;
            unsigned char *dd = b64dec(bresp_b64, &dn);
            if (dd) { size_t lim = dn < 300 ? dn : 300; dd[lim] = 0; fprintf(stderr, "[body] %.*s\n", (int)lim, (char *)dd); free(dd); }
        }

        char *eb64 = err && *err ? b64enc((const unsigned char *)err, strlen(err)) : strdup("");
        size_t rbn = 0;
        unsigned char *rbody = b64dec(bresp_b64, &rbn); // тело ОТВЕТА (bresp), не запроса
        resolve_fetch_raw(d, id, status, hresp_b64, eb64, (const char *)rbody, rbody ? rbn : 0);
        free(rbody);
        free(hresp_b64); free(bresp_b64); free(eb64); free(err);
        free(url); free(method); free(hjson); free(body);
    }
    free(data);
}

int main(int argc, char **argv) {
    if (argc < 2) { fprintf(stderr, "usage: %s <question> [model]\n", argv[0]); return 2; }
    const char *question = argv[1];
    const char *model = argc > 2 ? argv[2] : "gpt-5.4-mini";

    Duck *d = duck_new();

    // путь к ядру: $DUCKAI_JS, иначе ./duckai.js, иначе ./assets/duckai.js, иначе ../bot/lib/duckai.js
    const char *core = getenv("DUCKAI_JS");
    if (!core) core = "duckai.js";
    FILE *f = fopen(core, "rb");
    if (!f) { core = "assets/duckai.js"; f = fopen(core, "rb"); }
    if (!f) { core = "../bot/lib/duckai.js"; f = fopen(core, "rb"); }
    if (!f) { fprintf(stderr, "no duckai.js (укажи DUCKAI_JS=/путь/к/duckai.js)\n"); return 1; }
    fseek(f, 0, SEEK_END);
    long n = ftell(f);
    fseek(f, 0, SEEK_SET);
    char *src = malloc(n + 1);
    size_t got = fread(src, 1, n, f);
    src[got] = 0;
    fclose(f);
    if (duck_load_module(d, src, got) != 0) return 1;

    // opts -> JSON (вопрос с JSON-экранированием) -> b64
    size_t qn = strlen(question);
    char *esc = malloc(qn * 6 + 8);
    size_t w = 0;
    esc[w++] = '"';
    for (size_t i = 0; i < qn; i++) {
        unsigned char ch = (unsigned char)question[i];
        if (ch == '"') { esc[w++] = '\\'; esc[w++] = '"'; }
        else if (ch == '\\') { esc[w++] = '\\'; esc[w++] = '\\'; }
        else if (ch == '\n') { esc[w++] = '\\'; esc[w++] = 'n'; }
        else if (ch == '\r') { esc[w++] = '\\'; esc[w++] = 'r'; }
        else if (ch == '\t') { esc[w++] = '\\'; esc[w++] = 't'; }
        else if (ch < 0x20) w += snprintf(esc + w, 8, "\\u%04x", ch);
        else esc[w++] = ch;
    }
    esc[w++] = '"';
    esc[w] = 0;
    char *json = malloc(qn * 6 + 512);
    snprintf(json, qn * 6 + 512,
        "{\"model\":\"%s\",\"messages\":[{\"role\":\"user\",\"content\":%s}],\"effort\":\"none\"}",
        model, esc);
    char *ob64 = b64enc((const unsigned char *)json, strlen(json));
    char *rcode = malloc(strlen(ob64) + 64);
    snprintf(rcode, strlen(ob64) + 64, "__run(\"%s\")", ob64);
    free(ob64); free(esc); free(json);
    char *r = eval_str(d, rcode);
    free(r); free(rcode);

    // главный цикл: вынимаем fetch'и, исполняем curl, отвечаем, ждём результат
    for (int iter = 0; iter < 200000; iter++) {
        if (iter % 25 == 0) {
            char *dbg = eval_str(d, "__pending.length + '|' + String(globalThis.__error||'') + '|' + String(globalThis.__moderr||'') + '|' + (globalThis.__result!==undefined?'R':'') + '|' + (typeof duckai) + '/' + (duckai?typeof duckai.chat:'-')");
            fprintf(stderr, "[iter %d] %s\n", iter, dbg ? dbg : "(null)");
            free(dbg);
        }
        char *pb64 = eval_str(d, "__pollB64()");
        if (iter % 25 == 0) fprintf(stderr, "[poll b64] %s\n", pb64 ? pb64 : "(null)");
        if (pb64 && *pb64) {
            size_t n2;
            unsigned char *jd = b64dec(pb64, &n2);
            if (jd) {
                char *pb = realloc(jd, n2 + 1);
                pb[n2] = 0;
                fprintf(stderr, "[poll] %s\n", pb);
                process_requests(d, pb);
                free(pb);
            } else {
                fprintf(stderr, "[poll] decode fail: %s\n", pb64);
            }
        }
        free(pb64);
        // реальный setTimeout: тик из-за истёкших таймеров может разрезолвить fetch/чат
        char *tk = eval_str(d, "__tickTimers()");
        free(tk);
        char *res = eval_b64_result(d, "__resultB64()");
        if (res) {
            printf("%s\n", res);
            free(res);
            return 0;
        }
        struct timespec ts = {0, 20 * 1000000};
        nanosleep(&ts, NULL);
    }
    fprintf(stderr, "[bridge] timeout waiting for chat result\n");
    return 1;
}
#endif // BUILD_CLI
