import koffi from 'koffi'

// Talks directly to Chromium browsers through macOS's Apple Event Manager
// (AE.framework) and queries running/frontmost apps through AppKit (ObjC
// runtime), avoiding spawning `osascript` subprocesses and compiling
// AppleScript against each browser's .sdef dictionary on every call.
//
// `AESendMessage` is thread-safe since macOS 10.2 and runs via koffi's
// `.async` on libuv's worker pool, so Electron's main thread never blocks.

/** Error raised by an Apple Event send or target reply, preserving its OSStatus/error number. */
export class AppleEventError extends Error {
    readonly code: number
    constructor(message: string, code: number) {
        super(message)
        this.name = 'AppleEventError'
        this.code = code
    }
}

export interface TabRef {
    windowId: number
    tabId: number
}

export interface RunningAppInfo {
    pid: number
    bundleId: string
}

// AE / Carbon constants from CoreServices/AE.framework headers.
const fourCC = (s: string): number =>
    ((s.charCodeAt(0) << 24) | (s.charCodeAt(1) << 16) | (s.charCodeAt(2) << 8) | s.charCodeAt(3)) >>> 0

const strCC = (n: number): string =>
    String.fromCharCode((n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255)

const TYPE_NULL = fourCC('null')
const TYPE_BUND = fourCC('bund')
const TYPE_UTF8 = fourCC('utf8')
const TYPE_UTXT = fourCC('utxt')
const TYPE_TEXT = fourCC('TEXT')
const TYPE_LONG = fourCC('long')
const TYPE_COMP = fourCC('comp')
const TYPE_DOUB = fourCC('doub')
const TYPE_BOOL = fourCC('bool')
const TYPE_TRUE = fourCC('true')
const TYPE_FALS = fourCC('fals')
const TYPE_TYPE = fourCC('type')
const TYPE_ENUM = fourCC('enum')
const TYPE_ABSO = fourCC('abso')
const TYPE_LIST = fourCC('list')
const TYPE_RECO = fourCC('reco')
const TYPE_OBJ = fourCC('obj ')
const TYPE_EXMN = fourCC('exmn')
const TYPE_WILD = fourCC('****')

const FORM_PROP = fourCC('prop')
const FORM_INDX = fourCC('indx')
const FORM_ID = fourCC('ID  ')
const FORM_TEST = fourCC('test')

const K_ALL = fourCC('all ')
const K_BEGINS_WITH = fourCC('bgwt')
const K_DIRECT = fourCC('----')
const K_DATA = fourCC('data')
const K_ERRN = fourCC('errn')
const K_ERRS = fourCC('errs')

const CLASS_PROP = fourCC('prop')
const CLASS_WINDOW = fourCC('cwin')
const CLASS_TAB = fourCC('CrTb')

const SUITE_CORE = fourCC('core')
const SUITE_CHROMIUM = fourCC('CrSu')
const EV_GET_DATA = fourCC('getd')
const EV_SET_DATA = fourCC('setd')
const EV_EXEC_JS = fourCC('ExJa')
const KEY_JAVASCRIPT = fourCC('JvSc')

const PROP_ID = fourCC('ID  ')
const PROP_URL = fourCC('URL ')
const PROP_MODE = fourCC('mode')
const PROP_INDEX = fourCC('pidx')
const PROP_ACTIVE_TAB = fourCC('acTa')
const PROP_ACTIVE_TAB_INDEX = fourCC('acTI')

const K_AE_WAIT_REPLY = 0x00000003
const K_AUTO_GENERATE_RETURN_ID = -1
const K_ANY_TRANSACTION_ID = 0

// Common macOS AE OSStatus codes.
export const AE_ERR_PROC_NOT_FOUND = -600
export const AE_ERR_TIMED_OUT = -1712
export const AE_ERR_NO_SUCH_OBJECT = -1728
export const AE_ERR_NOT_PERMITTED = -1743

// AEDesc is `#pragma pack(push, 2)`: 4-byte DescType + 8-byte AEDataStorage = 12 bytes on 64-bit macOS.
const AEDESC_SIZE = 12

interface AeBindings {
    AEInitializeDesc: (desc: Buffer) => void
    AECreateDesc: (typeCode: number, dataPtr: Buffer | null, dataSize: number, result: Buffer) => number
    AECreateAppleEvent: (
        eventClass: number,
        eventId: number,
        target: Buffer,
        returnId: number,
        transactionId: number,
        result: Buffer,
    ) => number
    AEPutParamDesc: (event: Buffer, keyword: number, desc: Buffer) => number
    AEGetParamDesc: (event: Buffer, keyword: number, desiredType: number, result: Buffer) => number
    AECountItems: (list: Buffer, count: number[]) => number
    AEGetNthDesc: (list: Buffer, index: number, desiredType: number, keyword: number[], result: Buffer) => number
    AEGetDescDataSize: (desc: Buffer) => number
    AEGetDescData: (desc: Buffer, dataPtr: Buffer, maxSize: number) => number
    AEDisposeDesc: (desc: Buffer) => number
    AECoerceDesc: (desc: Buffer, toType: number, result: Buffer) => number
    CreateObjSpecifier: (
        desiredClass: number,
        container: Buffer,
        keyForm: number,
        keyData: Buffer,
        disposeInputs: number,
        result: Buffer,
    ) => number
    CreateCompDescriptor: (
        operator: number,
        operand1: Buffer,
        operand2: Buffer,
        disposeInputs: number,
        result: Buffer,
    ) => number
    AESendMessageAsync: (
        event: Buffer,
        reply: Buffer,
        sendMode: number,
        timeoutTicks: number,
        cb: (err: Error | null, status: number) => void,
    ) => void
}

let aeCache: AeBindings | null = null

function loadAe(): AeBindings {
    if (aeCache) return aeCache
    const lib = koffi.load('/System/Library/Frameworks/CoreServices.framework/Frameworks/AE.framework/AE')
    const sendMessage = lib.func(
        'int32_t AESendMessage(const void *event, void *reply, uint32_t sendMode, intptr_t timeOutInTicks)',
    )
    aeCache = {
        AEInitializeDesc: lib.func('void AEInitializeDesc(void *desc)'),
        AECreateDesc: lib.func(
            'int16_t AECreateDesc(uint32_t typeCode, const void *dataPtr, intptr_t dataSize, void *result)',
        ),
        AECreateAppleEvent: lib.func(
            'int16_t AECreateAppleEvent(uint32_t theAEEventClass, uint32_t theAEEventID, const void *target, int16_t returnID, int32_t transactionID, void *result)',
        ),
        AEPutParamDesc: lib.func('int16_t AEPutParamDesc(void *theAppleEvent, uint32_t theAEKeyword, const void *theAEDesc)'),
        AEGetParamDesc: lib.func(
            'int16_t AEGetParamDesc(const void *theAppleEvent, uint32_t theAEKeyword, uint32_t desiredType, void *result)',
        ),
        AECountItems: lib.func('int16_t AECountItems(const void *theAEDescList, _Out_ intptr_t *theCount)'),
        AEGetNthDesc: lib.func(
            'int16_t AEGetNthDesc(const void *theAEDescList, intptr_t index, uint32_t desiredType, _Out_ uint32_t *theAEKeyword, void *result)',
        ),
        AEGetDescDataSize: lib.func('intptr_t AEGetDescDataSize(const void *theAEDesc)'),
        AEGetDescData: lib.func('int16_t AEGetDescData(const void *theAEDesc, void *dataPtr, intptr_t maximumSize)'),
        AEDisposeDesc: lib.func('int16_t AEDisposeDesc(void *theAEDesc)'),
        AECoerceDesc: lib.func('int16_t AECoerceDesc(const void *theAEDesc, uint32_t toType, void *result)'),
        CreateObjSpecifier: lib.func(
            'int16_t CreateObjSpecifier(uint32_t desiredClass, void *theContainer, uint32_t keyForm, void *keyData, uint8_t disposeInputs, void *objSpecifier)',
        ),
        CreateCompDescriptor: lib.func(
            'int16_t CreateCompDescriptor(uint32_t comparisonOperator, void *operand1, void *operand2, uint8_t disposeInputs, void *theDescriptor)',
        ),
        AESendMessageAsync: sendMessage.async.bind(sendMessage),
    }
    return aeCache
}

// Objective-C / AppKit bindings for zero-overhead running/frontmost app queries and activation.
interface ObjcBindings {
    autoreleasePoolPush: () => unknown
    autoreleasePoolPop: (pool: unknown) => void
    nsStringClass: unknown
    nsWorkspaceClass: unknown
    nsRunningAppClass: unknown
    selStringWithUTF8: unknown
    selUTF8String: unknown
    selRunningAppsByBundleId: unknown
    selRunningAppWithPid: unknown
    selCount: unknown
    selObjectAtIndex: unknown
    selSharedWorkspace: unknown
    selFrontmostApplication: unknown
    selProcessIdentifier: unknown
    selBundleIdentifier: unknown
    selActivateWithOptions: unknown
    msgPtr0: (obj: unknown, sel: unknown) => unknown
    msgPtr1: (obj: unknown, sel: unknown, arg: unknown) => unknown
    msgPtrStr: (obj: unknown, sel: unknown, arg: string) => unknown
    msgPtrInt: (obj: unknown, sel: unknown, arg: number) => unknown
    msgPtrUInt: (obj: unknown, sel: unknown, arg: number) => unknown
    msgInt0: (obj: unknown, sel: unknown) => number
    msgUInt0: (obj: unknown, sel: unknown) => number
    msgBoolUInt: (obj: unknown, sel: unknown, arg: number) => boolean
    msgCStr0: (obj: unknown, sel: unknown) => string | null
}

let objcCache: ObjcBindings | null = null

function loadObjc(): ObjcBindings {
    if (objcCache) return objcCache
    const objc = koffi.load('/usr/lib/libobjc.A.dylib')
    koffi.load('/System/Library/Frameworks/AppKit.framework/AppKit')
    const sel = objc.func('void *sel_registerName(const char *)')
    const cls = objc.func('void *objc_getClass(const char *)')
    objcCache = {
        autoreleasePoolPush: objc.func('void *objc_autoreleasePoolPush(void)'),
        autoreleasePoolPop: objc.func('void objc_autoreleasePoolPop(void *)'),
        nsStringClass: cls('NSString'),
        nsWorkspaceClass: cls('NSWorkspace'),
        nsRunningAppClass: cls('NSRunningApplication'),
        selStringWithUTF8: sel('stringWithUTF8String:'),
        selUTF8String: sel('UTF8String'),
        selRunningAppsByBundleId: sel('runningApplicationsWithBundleIdentifier:'),
        selRunningAppWithPid: sel('runningApplicationWithProcessIdentifier:'),
        selCount: sel('count'),
        selObjectAtIndex: sel('objectAtIndex:'),
        selSharedWorkspace: sel('sharedWorkspace'),
        selFrontmostApplication: sel('frontmostApplication'),
        selProcessIdentifier: sel('processIdentifier'),
        selBundleIdentifier: sel('bundleIdentifier'),
        selActivateWithOptions: sel('activateWithOptions:'),
        msgPtr0: objc.func('objc_msgSend', 'void *', ['void *', 'void *']),
        msgPtr1: objc.func('objc_msgSend', 'void *', ['void *', 'void *', 'void *']),
        msgPtrStr: objc.func('objc_msgSend', 'void *', ['void *', 'void *', 'const char *']),
        msgPtrInt: objc.func('objc_msgSend', 'void *', ['void *', 'void *', 'int32_t']),
        msgPtrUInt: objc.func('objc_msgSend', 'void *', ['void *', 'void *', 'uintptr_t']),
        msgInt0: objc.func('objc_msgSend', 'int32_t', ['void *', 'void *']),
        msgUInt0: objc.func('objc_msgSend', 'uintptr_t', ['void *', 'void *']),
        msgBoolUInt: objc.func('objc_msgSend', 'bool', ['void *', 'void *', 'uintptr_t']),
        msgCStr0: objc.func('objc_msgSend', 'const char *', ['void *', 'void *']),
    }
    return objcCache
}

function withAutoreleasePool<T>(fn: (objc: ObjcBindings) => T): T {
    const objc = loadObjc()
    const pool = objc.autoreleasePoolPush()
    try {
        return fn(objc)
    } finally {
        objc.autoreleasePoolPop(pool)
    }
}

const NS_APPLICATION_ACTIVATE_IGNORING_OTHER_APPS = 1 << 1

/** Whether any process with `bundleId` is currently running (~0.05ms, no Automation prompt). */
export function isAppRunning(bundleId: string): boolean {
    return withAutoreleasePool((o) => {
        const nsStr = o.msgPtrStr(o.nsStringClass, o.selStringWithUTF8, bundleId)
        const apps = o.msgPtr1(o.nsRunningAppClass, o.selRunningAppsByBundleId, nsStr)
        return apps ? o.msgUInt0(apps, o.selCount) > 0 : false
    })
}

/** The currently frontmost macOS application via NSWorkspace (~0.05ms, no Automation permission). */
export function getFrontmostApp(): RunningAppInfo | null {
    return withAutoreleasePool((o) => {
        const ws = o.msgPtr0(o.nsWorkspaceClass, o.selSharedWorkspace)
        const app = ws ? o.msgPtr0(ws, o.selFrontmostApplication) : null
        if (!app) return null
        const pid = o.msgInt0(app, o.selProcessIdentifier)
        if (!pid) return null
        const bidObj = o.msgPtr0(app, o.selBundleIdentifier)
        const bundleId = bidObj ? (o.msgCStr0(bidObj, o.selUTF8String) ?? '') : ''
        return { pid, bundleId }
    })
}

/** Brings the app with `pid` to the front via NSRunningApplication (~0.1ms). */
export function activateAppByPid(pid: number): boolean {
    return withAutoreleasePool((o) => {
        const app = o.msgPtrInt(o.nsRunningAppClass, o.selRunningAppWithPid, pid)
        if (!app) return false
        return o.msgBoolUInt(app, o.selActivateWithOptions, NS_APPLICATION_ACTIVATE_IGNORING_OTHER_APPS)
    })
}

/** Brings the running app with `bundleId` to the front via NSRunningApplication (~0.1ms). */
export function activateAppByBundleId(bundleId: string): boolean {
    return withAutoreleasePool((o) => {
        const nsStr = o.msgPtrStr(o.nsStringClass, o.selStringWithUTF8, bundleId)
        const apps = o.msgPtr1(o.nsRunningAppClass, o.selRunningAppsByBundleId, nsStr)
        if (!apps || o.msgUInt0(apps, o.selCount) === 0) return false
        const app = o.msgPtrUInt(apps, o.selObjectAtIndex, 0)
        if (!app) return false
        return o.msgBoolUInt(app, o.selActivateWithOptions, NS_APPLICATION_ACTIVATE_IGNORING_OTHER_APPS)
    })
}

// Per-target-browser serial queue. Sending concurrent AESendMessage calls to
// the SAME target app triggers ~500ms Mach reply-port contention in macOS,
// whereas different target browsers run in parallel at full speed (~5-15ms).
const browserQueues = new Map<string, Promise<unknown>>()

function enqueueForBundle<T>(bundleId: string, fn: () => Promise<T>): Promise<T> {
    const prev = browserQueues.get(bundleId) ?? Promise.resolve()
    const next = prev.then(fn, fn)
    const cleanup = next.then(
        () => {
            if (browserQueues.get(bundleId) === cleanup) browserQueues.delete(bundleId)
        },
        () => {
            if (browserQueues.get(bundleId) === cleanup) browserQueues.delete(bundleId)
        },
    )
    browserQueues.set(bundleId, cleanup)
    return next
}

// Low-level AEDesc builders and decoders.

function allocDesc(ae: AeBindings): Buffer {
    const buf = Buffer.alloc(AEDESC_SIZE)
    ae.AEInitializeDesc(buf)
    return buf
}

function createDesc(ae: AeBindings, typeCode: number, data: Buffer | null): Buffer {
    const desc = allocDesc(ae)
    const err = ae.AECreateDesc(typeCode, data, data ? data.length : 0, desc)
    if (err !== 0) throw new AppleEventError(`AECreateDesc failed (${err})`, err)
    return desc
}

function createUTF8Desc(ae: AeBindings, value: string): Buffer {
    return createDesc(ae, TYPE_UTF8, Buffer.from(value, 'utf8'))
}

function createUInt32Desc(ae: AeBindings, typeCode: number, value: number): Buffer {
    const buf = Buffer.alloc(4)
    buf.writeUInt32LE(value >>> 0, 0)
    return createDesc(ae, typeCode, buf)
}

function createInt32Desc(ae: AeBindings, value: number): Buffer {
    const buf = Buffer.alloc(4)
    buf.writeInt32LE(value | 0, 0)
    return createDesc(ae, TYPE_LONG, buf)
}

function makeObjSpec(
    ae: AeBindings,
    desiredClass: number,
    container: Buffer,
    keyForm: number,
    keyData: Buffer,
): Buffer {
    const spec = allocDesc(ae)
    const err = ae.CreateObjSpecifier(desiredClass, container, keyForm, keyData, 0, spec)
    if (err !== 0) {
        ae.AEDisposeDesc(spec)
        throw new AppleEventError(`CreateObjSpecifier failed (${err})`, err)
    }
    return spec
}

function makePropSpec(ae: AeBindings, container: Buffer, propCode: number): Buffer {
    const key = createUInt32Desc(ae, TYPE_TYPE, propCode)
    try {
        return makeObjSpec(ae, CLASS_PROP, container, FORM_PROP, key)
    } finally {
        ae.AEDisposeDesc(key)
    }
}

function makeAllSpec(ae: AeBindings, container: Buffer, classCode: number): Buffer {
    const key = createUInt32Desc(ae, TYPE_ABSO, K_ALL)
    try {
        return makeObjSpec(ae, classCode, container, FORM_INDX, key)
    } finally {
        ae.AEDisposeDesc(key)
    }
}

function makeIndexSpec(ae: AeBindings, container: Buffer, classCode: number, index1Based: number): Buffer {
    const key = createInt32Desc(ae, index1Based)
    try {
        return makeObjSpec(ae, classCode, container, FORM_INDX, key)
    } finally {
        ae.AEDisposeDesc(key)
    }
}

function makeIdSpec(ae: AeBindings, container: Buffer, classCode: number, id: number | string): Buffer {
    const key = createUTF8Desc(ae, String(id))
    try {
        return makeObjSpec(ae, classCode, container, FORM_ID, key)
    } finally {
        ae.AEDisposeDesc(key)
    }
}

interface DecodedObjSpec {
    want: string | null
    form: string | null
    seld: unknown
    from: unknown
}

function decodeDesc(ae: AeBindings, desc: Buffer): unknown {
    const t = desc.readUInt32LE(0)
    if (t === TYPE_NULL) return null
    if (t === TYPE_TRUE) return true
    if (t === TYPE_FALS) return false
    if (t === TYPE_BOOL) {
        const buf = Buffer.alloc(1)
        ae.AEGetDescData(desc, buf, 1)
        return buf[0] !== 0
    }
    if (t === TYPE_UTF8) {
        const size = ae.AEGetDescDataSize(desc)
        const buf = Buffer.alloc(size)
        if (size > 0) ae.AEGetDescData(desc, buf, size)
        return buf.toString('utf8')
    }
    if (t === TYPE_UTXT) {
        const size = ae.AEGetDescDataSize(desc)
        const buf = Buffer.alloc(size)
        if (size > 0) ae.AEGetDescData(desc, buf, size)
        return buf.toString('utf16le')
    }
    if (t === TYPE_TEXT) {
        const size = ae.AEGetDescDataSize(desc)
        const buf = Buffer.alloc(size)
        if (size > 0) ae.AEGetDescData(desc, buf, size)
        return buf.toString('latin1')
    }
    if (t === TYPE_LONG) {
        const buf = Buffer.alloc(4)
        ae.AEGetDescData(desc, buf, 4)
        return buf.readInt32LE(0)
    }
    if (t === TYPE_COMP) {
        const buf = Buffer.alloc(8)
        ae.AEGetDescData(desc, buf, 8)
        return Number(buf.readBigInt64LE(0))
    }
    if (t === TYPE_DOUB) {
        const buf = Buffer.alloc(8)
        ae.AEGetDescData(desc, buf, 8)
        return buf.readDoubleLE(0)
    }
    if (t === TYPE_TYPE || t === TYPE_ENUM) {
        const buf = Buffer.alloc(4)
        ae.AEGetDescData(desc, buf, 4)
        const code = strCC(buf.readUInt32LE(0))
        // `msng` is AppleScript's `missing value` (e.g. JS returning undefined).
        return code === 'msng' ? null : code
    }
    if (t === TYPE_LIST) {
        const countOut = [0]
        if (ae.AECountItems(desc, countOut) !== 0) return []
        const items: unknown[] = []
        for (let i = 1; i <= countOut[0]; i++) {
            const item = allocDesc(ae)
            const kw = [0]
            if (ae.AEGetNthDesc(desc, i, TYPE_WILD, kw, item) === 0) {
                try {
                    items.push(decodeDesc(ae, item))
                } finally {
                    ae.AEDisposeDesc(item)
                }
            }
        }
        return items
    }
    if (t === TYPE_OBJ) {
        const reco = allocDesc(ae)
        if (ae.AECoerceDesc(desc, TYPE_RECO, reco) === 0) {
            try {
                const field = (key: string): unknown => {
                    const d = allocDesc(ae)
                    if (ae.AEGetParamDesc(reco, fourCC(key), TYPE_WILD, d) !== 0) return null
                    try {
                        return decodeDesc(ae, d)
                    } finally {
                        ae.AEDisposeDesc(d)
                    }
                }
                const want = field('want')
                const form = field('form')
                return {
                    want: typeof want === 'string' ? want : null,
                    form: typeof form === 'string' ? form : null,
                    seld: field('seld'),
                    from: field('from'),
                } satisfies DecodedObjSpec
            } finally {
                ae.AEDisposeDesc(reco)
            }
        }
    }
    return null
}

function statusMessage(status: number): string {
    if (status === AE_ERR_TIMED_OUT) return `AppleEvent timed out (${status})`
    if (status === AE_ERR_NOT_PERMITTED) return `Not authorized to send Apple events (${status})`
    if (status === AE_ERR_PROC_NOT_FOUND) return `Application isn't running (${status})`
    return `AppleEvent failed (${status})`
}

function sendEvent(
    bundleId: string,
    eventClass: number,
    eventId: number,
    populate: (ae: AeBindings, event: Buffer) => void,
    timeoutMs: number,
): Promise<unknown> {
    return enqueueForBundle(bundleId, () => {
        const ae = loadAe()
        const target = createDesc(ae, TYPE_BUND, Buffer.from(bundleId, 'utf8'))
        const event = allocDesc(ae)
        const createErr = ae.AECreateAppleEvent(
            eventClass,
            eventId,
            target,
            K_AUTO_GENERATE_RETURN_ID,
            K_ANY_TRANSACTION_ID,
            event,
        )
        ae.AEDisposeDesc(target)
        if (createErr !== 0) {
            ae.AEDisposeDesc(event)
            return Promise.reject(new AppleEventError(`AECreateAppleEvent failed (${createErr})`, createErr))
        }
        try {
            populate(ae, event)
        } catch (error) {
            ae.AEDisposeDesc(event)
            return Promise.reject(error)
        }

        const timeoutTicks = Math.max(1, Math.round((timeoutMs / 1000) * 60))
        const reply = allocDesc(ae)
        return new Promise((resolve, reject) => {
            ae.AESendMessageAsync(event, reply, K_AE_WAIT_REPLY, timeoutTicks, (callErr, status) => {
                ae.AEDisposeDesc(event)
                try {
                    if (callErr) return reject(callErr)
                    if (status !== 0) return reject(new AppleEventError(statusMessage(status), status))

                    const errDesc = allocDesc(ae)
                    if (ae.AEGetParamDesc(reply, K_ERRN, TYPE_LONG, errDesc) === 0) {
                        const errCode = Number(decodeDesc(ae, errDesc))
                        ae.AEDisposeDesc(errDesc)
                        if (errCode !== 0) {
                            let message = statusMessage(errCode)
                            const msgDesc = allocDesc(ae)
                            if (ae.AEGetParamDesc(reply, K_ERRS, TYPE_UTF8, msgDesc) === 0) {
                                const decoded = decodeDesc(ae, msgDesc)
                                ae.AEDisposeDesc(msgDesc)
                                if (typeof decoded === 'string' && decoded) message = `${decoded} (${errCode})`
                            }
                            return reject(new AppleEventError(message, errCode))
                        }
                    }

                    const resultDesc = allocDesc(ae)
                    if (ae.AEGetParamDesc(reply, K_DIRECT, TYPE_WILD, resultDesc) !== 0) {
                        return resolve(null)
                    }
                    try {
                        resolve(decodeDesc(ae, resultDesc))
                    } finally {
                        ae.AEDisposeDesc(resultDesc)
                    }
                } finally {
                    ae.AEDisposeDesc(reply)
                }
            })
        })
    })
}

function collectTabRefs(node: unknown, out: TabRef[]): void {
    if (Array.isArray(node)) {
        for (const item of node) collectTabRefs(item, out)
        return
    }
    if (!node || typeof node !== 'object') return
    const obj = node as Partial<DecodedObjSpec>
    if (obj.want === 'CrTb' && obj.from && typeof obj.from === 'object') {
        const parent = obj.from as Partial<DecodedObjSpec>
        const windowId = Number(parent.seld)
        const tabId = Number(obj.seld)
        if (Number.isInteger(windowId) && Number.isInteger(tabId)) {
            out.push({ windowId, tabId })
        }
    }
}

/**
 * Finds every tab across all windows of `bundleId` whose URL starts with
 * `urlPrefix`, in a single Apple Event (`whose URL starts with ...`).
 */
export async function findTabsByUrlPrefix(
    bundleId: string,
    urlPrefix: string,
    timeoutMs = 10_000,
): Promise<TabRef[]> {
    try {
        const result = await sendEvent(
            bundleId,
            SUITE_CORE,
            EV_GET_DATA,
            (ae, event) => {
                const exmn = createDesc(ae, TYPE_EXMN, null)
                const urlOfIt = makePropSpec(ae, exmn, PROP_URL)
                const prefix = createUTF8Desc(ae, urlPrefix)
                const comp = allocDesc(ae)
                const compErr = ae.CreateCompDescriptor(K_BEGINS_WITH, urlOfIt, prefix, 0, comp)
                ae.AEDisposeDesc(prefix)
                ae.AEDisposeDesc(urlOfIt)
                ae.AEDisposeDesc(exmn)
                if (compErr !== 0) {
                    ae.AEDisposeDesc(comp)
                    throw new AppleEventError(`CreateCompDescriptor failed (${compErr})`, compErr)
                }
                const nullDesc = allocDesc(ae)
                const allWins = makeAllSpec(ae, nullDesc, CLASS_WINDOW)
                let filteredTabs: Buffer | null = null
                try {
                    filteredTabs = makeObjSpec(ae, CLASS_TAB, allWins, FORM_TEST, comp)
                    ae.AEPutParamDesc(event, K_DIRECT, filteredTabs)
                } finally {
                    if (filteredTabs) ae.AEDisposeDesc(filteredTabs)
                    ae.AEDisposeDesc(allWins)
                    ae.AEDisposeDesc(nullDesc)
                    ae.AEDisposeDesc(comp)
                }
            },
            timeoutMs,
        )
        const tabs: TabRef[] = []
        collectTabRefs(result, tabs)
        return tabs
    } catch (error) {
        // A browser with zero windows can answer errAENoSuchObject for `every window`.
        if (error instanceof AppleEventError && error.code === AE_ERR_NO_SUCH_OBJECT) return []
        throw error
    }
}

/** Executes JavaScript inside one specific tab and returns its string result (or ''). */
export async function executeTabJs(
    bundleId: string,
    windowId: number,
    tabId: number,
    js: string,
    timeoutMs = 3000,
): Promise<string> {
    const result = await sendEvent(
        bundleId,
        SUITE_CHROMIUM,
        EV_EXEC_JS,
        (ae, event) => {
            const nullDesc = allocDesc(ae)
            const winSpec = makeIdSpec(ae, nullDesc, CLASS_WINDOW, windowId)
            const tabSpec = makeIdSpec(ae, winSpec, CLASS_TAB, tabId)
            const jsDesc = createUTF8Desc(ae, js)
            try {
                ae.AEPutParamDesc(event, K_DIRECT, tabSpec)
                ae.AEPutParamDesc(event, KEY_JAVASCRIPT, jsDesc)
            } finally {
                ae.AEDisposeDesc(jsDesc)
                ae.AEDisposeDesc(tabSpec)
                ae.AEDisposeDesc(winSpec)
                ae.AEDisposeDesc(nullDesc)
            }
        },
        timeoutMs,
    )
    return result === null || result === undefined ? '' : String(result)
}

/** Probes whether "Allow JavaScript from Apple Events" works on `active tab of window 1`. */
export async function probeActiveTab(bundleId: string, timeoutMs = 1000): Promise<'ok' | number> {
    try {
        await sendEvent(
            bundleId,
            SUITE_CHROMIUM,
            EV_EXEC_JS,
            (ae, event) => {
                const nullDesc = allocDesc(ae)
                const win1 = makeIndexSpec(ae, nullDesc, CLASS_WINDOW, 1)
                const activeTab = makePropSpec(ae, win1, PROP_ACTIVE_TAB)
                const jsDesc = createUTF8Desc(ae, '1')
                try {
                    ae.AEPutParamDesc(event, K_DIRECT, activeTab)
                    ae.AEPutParamDesc(event, KEY_JAVASCRIPT, jsDesc)
                } finally {
                    ae.AEDisposeDesc(jsDesc)
                    ae.AEDisposeDesc(activeTab)
                    ae.AEDisposeDesc(win1)
                    ae.AEDisposeDesc(nullDesc)
                }
            },
            timeoutMs,
        )
        return 'ok'
    } catch (error) {
        if (error instanceof AppleEventError) return error.code
        return -1
    }
}

/** Returns the mode ('normal' or 'incognito') of one browser window. */
export async function getWindowMode(bundleId: string, windowId: number, timeoutMs = 3000): Promise<string> {
    const result = await sendEvent(
        bundleId,
        SUITE_CORE,
        EV_GET_DATA,
        (ae, event) => {
            const nullDesc = allocDesc(ae)
            const winSpec = makeIdSpec(ae, nullDesc, CLASS_WINDOW, windowId)
            const modeSpec = makePropSpec(ae, winSpec, PROP_MODE)
            try {
                ae.AEPutParamDesc(event, K_DIRECT, modeSpec)
            } finally {
                ae.AEDisposeDesc(modeSpec)
                ae.AEDisposeDesc(winSpec)
                ae.AEDisposeDesc(nullDesc)
            }
        },
        timeoutMs,
    )
    return typeof result === 'string' ? result : 'normal'
}

/** Returns the tab IDs (in tab-strip order) of one browser window. */
export async function getWindowTabIds(bundleId: string, windowId: number, timeoutMs = 3000): Promise<number[]> {
    const result = await sendEvent(
        bundleId,
        SUITE_CORE,
        EV_GET_DATA,
        (ae, event) => {
            const nullDesc = allocDesc(ae)
            const winSpec = makeIdSpec(ae, nullDesc, CLASS_WINDOW, windowId)
            const allTabs = makeAllSpec(ae, winSpec, CLASS_TAB)
            const idsSpec = makePropSpec(ae, allTabs, PROP_ID)
            try {
                ae.AEPutParamDesc(event, K_DIRECT, idsSpec)
            } finally {
                ae.AEDisposeDesc(idsSpec)
                ae.AEDisposeDesc(allTabs)
                ae.AEDisposeDesc(winSpec)
                ae.AEDisposeDesc(nullDesc)
            }
        },
        timeoutMs,
    )
    if (!Array.isArray(result)) return []
    return result.map(Number).filter(Number.isInteger)
}

/** Returns the ID of the active tab of one browser window. */
export async function getActiveTabId(bundleId: string, windowId: number, timeoutMs = 3000): Promise<number | null> {
    const result = await sendEvent(
        bundleId,
        SUITE_CORE,
        EV_GET_DATA,
        (ae, event) => {
            const nullDesc = allocDesc(ae)
            const winSpec = makeIdSpec(ae, nullDesc, CLASS_WINDOW, windowId)
            const activeTab = makePropSpec(ae, winSpec, PROP_ACTIVE_TAB)
            const idSpec = makePropSpec(ae, activeTab, PROP_ID)
            try {
                ae.AEPutParamDesc(event, K_DIRECT, idSpec)
            } finally {
                ae.AEDisposeDesc(idSpec)
                ae.AEDisposeDesc(activeTab)
                ae.AEDisposeDesc(winSpec)
                ae.AEDisposeDesc(nullDesc)
            }
        },
        timeoutMs,
    )
    const id = Number(result)
    return Number.isInteger(id) && result !== null ? id : null
}

/** Sets `active tab index` (1-based) of one browser window. */
export async function setActiveTabIndex(
    bundleId: string,
    windowId: number,
    index1Based: number,
    timeoutMs = 3000,
): Promise<void> {
    await sendEvent(
        bundleId,
        SUITE_CORE,
        EV_SET_DATA,
        (ae, event) => {
            const nullDesc = allocDesc(ae)
            const winSpec = makeIdSpec(ae, nullDesc, CLASS_WINDOW, windowId)
            const propSpec = makePropSpec(ae, winSpec, PROP_ACTIVE_TAB_INDEX)
            const val = createInt32Desc(ae, index1Based)
            try {
                ae.AEPutParamDesc(event, K_DIRECT, propSpec)
                ae.AEPutParamDesc(event, K_DATA, val)
            } finally {
                ae.AEDisposeDesc(val)
                ae.AEDisposeDesc(propSpec)
                ae.AEDisposeDesc(winSpec)
                ae.AEDisposeDesc(nullDesc)
            }
        },
        timeoutMs,
    )
}

/** Sets `index` of one browser window to 1 (bringing it to the front of its app). */
export async function bringWindowToFront(bundleId: string, windowId: number, timeoutMs = 3000): Promise<void> {
    await sendEvent(
        bundleId,
        SUITE_CORE,
        EV_SET_DATA,
        (ae, event) => {
            const nullDesc = allocDesc(ae)
            const winSpec = makeIdSpec(ae, nullDesc, CLASS_WINDOW, windowId)
            const propSpec = makePropSpec(ae, winSpec, PROP_INDEX)
            const val = createInt32Desc(ae, 1)
            try {
                ae.AEPutParamDesc(event, K_DIRECT, propSpec)
                ae.AEPutParamDesc(event, K_DATA, val)
            } finally {
                ae.AEDisposeDesc(val)
                ae.AEDisposeDesc(propSpec)
                ae.AEDisposeDesc(winSpec)
                ae.AEDisposeDesc(nullDesc)
            }
        },
        timeoutMs,
    )
}
