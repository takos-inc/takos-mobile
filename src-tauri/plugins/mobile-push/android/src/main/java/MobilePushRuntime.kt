package jp.takos.mobile.push

import app.tauri.plugin.JSObject
import java.util.WeakHashMap

internal const val EVENT_NOTIFICATION_RECEIVED = "notification-received"
internal const val EVENT_NOTIFICATION_TAPPED = "notification-tapped"
internal const val EVENT_TOKEN_REFRESH = "token-refresh"

private const val MAX_PENDING_EVENTS = 32

internal object MobilePushRuntime {
    // Track listener activation per MobilePushPlugin instance so Activity
    // recreation queues launch notification taps until the replacement WebView
    // activates its listener, while preserving explicit sign-out suppression
    // across Activity recreation until a new session calls activate().
    private val pluginActivatedEvents =
        WeakHashMap<MobilePushPlugin, MutableSet<String>>()
    private val suppressedEvents = mutableSetOf<String>()
    private val pendingEvents = mutableMapOf<String, ArrayDeque<JSObject>>()
    private var plugin: MobilePushPlugin? = null
    private var registrationEnabled = false
    private var registrationGeneration = 0L

    @Synchronized
    fun beginRegistration(): Long {
        if (!registrationEnabled) registrationGeneration += 1
        registrationEnabled = true
        return registrationGeneration
    }

    @Synchronized
    fun disableRegistration(): Long {
        registrationEnabled = false
        registrationGeneration += 1
        pendingEvents.remove(EVENT_TOKEN_REFRESH)
        return registrationGeneration
    }

    @Synchronized
    fun currentRegistrationGeneration(): Long = registrationGeneration

    @Synchronized
    fun isRegistrationCurrent(generation: Long): Boolean =
        registrationEnabled && registrationGeneration == generation

    @Synchronized
    fun acceptsRegistrationEvents(): Boolean = registrationEnabled

    @Synchronized
    fun shouldRestoreAfterUnregister(generation: Long): Boolean =
        registrationEnabled && registrationGeneration != generation

    @Synchronized
    fun attach(next: MobilePushPlugin) {
        if (plugin !== next) {
            plugin = next
            pluginActivatedEvents.getOrPut(next) { mutableSetOf() }
        }
    }

    @Synchronized
    fun detach(current: MobilePushPlugin) {
        pluginActivatedEvents.remove(current)
        if (plugin === current) plugin = null
    }

    fun publish(event: String, payload: JSObject) {
        val target = synchronized(this) {
            if (event in suppressedEvents) {
                null
            } else {
                val current = plugin
                val activatedEvents = current?.let { pluginActivatedEvents[it] }
                if (activatedEvents != null && event in activatedEvents) {
                    current
                } else {
                    enqueue(event, payload)
                    null
                }
            }
        }
        target?.emit(event, payload)
    }

    fun activate(event: String, current: MobilePushPlugin) {
        val pending = synchronized(this) {
            // Ignore late activation calls from a replaced or detached plugin
            // instance so an obsolete Activity cannot reclaim event dispatch.
            if (plugin !== current) {
                return@synchronized emptyList<JSObject>()
            }
            suppressedEvents.remove(event)
            val activatedEvents =
                pluginActivatedEvents.getOrPut(current) { mutableSetOf() }
            activatedEvents.add(event)
            pendingEvents.remove(event)?.toList().orEmpty()
        }
        for (payload in pending) current.emit(event, payload)
    }

    @Synchronized
    fun deactivate(event: String, current: MobilePushPlugin) {
        // Ignore teardown calls from a previously replaced plugin instance so
        // they cannot suppress or discard events queued for the new Activity.
        if (plugin !== current) return
        // Suppress this event across detach and Activity recreation until a
        // subsequent session explicitly activates it again.
        pluginActivatedEvents[current]?.remove(event)
        suppressedEvents.add(event)
        pendingEvents.remove(event)
    }

    @Synchronized
    private fun enqueue(event: String, payload: JSObject) {
        val queue = pendingEvents.getOrPut(event) { ArrayDeque() }
        if (event == EVENT_TOKEN_REFRESH) queue.clear()
        while (queue.size >= MAX_PENDING_EVENTS) queue.removeFirst()
        queue.addLast(payload)
    }
}
