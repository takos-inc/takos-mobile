package jp.takos.mobile.push

import android.Manifest
import android.app.Activity
import android.app.Application
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.webkit.WebView
import androidx.activity.ComponentActivity
import androidx.activity.result.ActivityResultLauncher
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin
import com.google.firebase.FirebaseApp
import com.google.firebase.installations.FirebaseInstallations
import com.google.firebase.messaging.FirebaseMessaging
import java.util.Collections
import java.util.WeakHashMap
import java.util.concurrent.atomic.AtomicBoolean

private const val NOTIFICATION_PERMISSION_LAUNCHER_KEY =
    "jp.takos.mobile.push.POST_NOTIFICATIONS"
private const val TAP_HANDLED_EXTRA = "jp.takos.mobile.push.TAP_HANDLED"
private const val MAX_INSTALLATION_ID_LENGTH = 4096
private const val REGISTRATION_REQUEST_TIMEOUT_MILLIS = 20_000L

@InvokeArg
class PushEventRequest {
    var event: String = ""
}

@TauriPlugin
class MobilePushPlugin(private val activity: Activity) : Plugin(activity) {
    private val mainHandler = Handler(Looper.getMainLooper())
    private val hostActivityClass = activity.javaClass
    private val lifecycleRegistered = AtomicBoolean(false)
    @Volatile
    private var currentActivity: Activity = activity
    private var boundPermissionActivity: ComponentActivity? = null
    private var permissionLauncher: ActivityResultLauncher<String>? = null
    private val pendingPermissionInvokes = mutableListOf<Invoke>()
    private var permissionRequestInFlight = false
    private val restoredFromSavedStateActivities: MutableSet<Activity> =
        Collections.newSetFromMap(WeakHashMap())
    private var awaitingConfigChangeRestore = false

    private val activityLifecycleCallbacks =
        object : Application.ActivityLifecycleCallbacks {
            override fun onActivityCreated(
                next: Activity,
                savedInstanceState: Bundle?,
            ) {
                // Do not re-attach in onActivityCreated: if Tauri replaces the
                // plugin instance during the new Activity's onCreate, the
                // replacement's load() will retire this instance before
                // onActivityResumed runs.
                if (MobilePushRuntime.isRetired(this@MobilePushPlugin)) {
                    awaitingConfigChangeRestore = false
                    unbindPermissionLauncher(cancelPending = true)
                    next.application.unregisterActivityLifecycleCallbacks(this)
                    return
                }
                if (next.javaClass == hostActivityClass && savedInstanceState != null) {
                    restoredFromSavedStateActivities.add(next)
                }
            }

            override fun onActivityStarted(next: Activity) {
                adoptLiveActivityIfRetained(next, this)
            }

            override fun onActivityResumed(next: Activity) {
                adoptLiveActivityIfRetained(next, this)
            }

            override fun onActivityPaused(next: Activity) {}

            override fun onActivityStopped(next: Activity) {}

            override fun onActivitySaveInstanceState(
                next: Activity,
                outState: Bundle,
            ) {}

            override fun onActivityDestroyed(destroyed: Activity) {
                handleActivityDestroyed(destroyed)
            }
        }

    private fun runOnMainThread(block: () -> Unit) {
        if (Looper.myLooper() === Looper.getMainLooper()) {
            block()
        } else {
            mainHandler.post(block)
        }
    }

    private fun bindPermissionLauncher(
        candidate: Activity,
    ): ActivityResultLauncher<String>? {
        val componentActivity = candidate as? ComponentActivity ?: return null
        if (componentActivity.isDestroyed || componentActivity.isFinishing) {
            if (boundPermissionActivity === componentActivity) {
                if (componentActivity.isChangingConfigurations && permissionRequestInFlight) {
                    awaitingConfigChangeRestore = true
                }
                unbindPermissionLauncher(
                    onlyIfActivity = componentActivity,
                    cancelPending = !componentActivity.isChangingConfigurations,
                )
            }
            return null
        }
        val existing = permissionLauncher
        if (boundPermissionActivity === componentActivity && existing != null) {
            return existing
        }
        val restoredFromSavedState =
            restoredFromSavedStateActivities.remove(componentActivity)
        // Only carry an in-flight permission request across Activity rebinding
        // when the replacement Activity was genuinely restored from a
        // configuration change; independent Activity replacements have a fresh
        // ActivityResultRegistry and must cancel stale invokes so future
        // requests are never stuck behind permissionRequestInFlight.
        val canCarryPendingRequest =
            (boundPermissionActivity?.isChangingConfigurations == true ||
                awaitingConfigChangeRestore) &&
                restoredFromSavedState
        awaitingConfigChangeRestore = false
        unbindPermissionLauncher(
            cancelPending = permissionRequestInFlight && !canCarryPendingRequest,
        )
        val launcher =
            componentActivity.activityResultRegistry.register(
                NOTIFICATION_PERMISSION_LAUNCHER_KEY,
                ActivityResultContracts.RequestPermission(),
            ) { granted ->
                onNotificationPermissionResult(granted)
            }
        boundPermissionActivity = componentActivity
        permissionLauncher = launcher
        return launcher
    }

    private fun unbindPermissionLauncher(
        onlyIfActivity: Activity? = null,
        cancelPending: Boolean = false,
    ) {
        if (onlyIfActivity != null && boundPermissionActivity !== onlyIfActivity) {
            return
        }
        permissionLauncher?.unregister()
        permissionLauncher = null
        boundPermissionActivity = null
        if (cancelPending) {
            rejectPendingPermissionInvokes(
                "Notification permission request was cancelled.",
            )
        }
    }

    private fun onNotificationPermissionResult(granted: Boolean) {
        val invokes = pendingPermissionInvokes.toList()
        pendingPermissionInvokes.clear()
        permissionRequestInFlight = false
        for (pendingInvoke in invokes) {
            resolvePermission(pendingInvoke, granted)
        }
    }

    private fun rejectPendingPermissionInvokes(message: String) {
        val invokes = pendingPermissionInvokes.toList()
        pendingPermissionInvokes.clear()
        permissionRequestInFlight = false
        for (pendingInvoke in invokes) {
            pendingInvoke.reject(message)
        }
    }

    private fun handleActivityDestroyed(destroyed: Activity) {
        restoredFromSavedStateActivities.remove(destroyed)
        if (destroyed === boundPermissionActivity) {
            if (destroyed.isChangingConfigurations && permissionRequestInFlight) {
                awaitingConfigChangeRestore = true
            } else if (!destroyed.isChangingConfigurations) {
                awaitingConfigChangeRestore = false
            }
            unbindPermissionLauncher(
                onlyIfActivity = destroyed,
                cancelPending = !destroyed.isChangingConfigurations,
            )
        } else if (
            destroyed.javaClass == hostActivityClass &&
            boundPermissionActivity == null &&
            !destroyed.isChangingConfigurations
        ) {
            awaitingConfigChangeRestore = false
            rejectPendingPermissionInvokes(
                "Notification permission request was cancelled.",
            )
        }
        if (destroyed === currentActivity) {
            MobilePushRuntime.detach(this)
        }
    }

    private fun adoptLiveActivityIfRetained(
        next: Activity,
        callbacks: Application.ActivityLifecycleCallbacks,
    ) {
        if (MobilePushRuntime.isRetired(this)) {
            unbindPermissionLauncher(cancelPending = true)
            next.application.unregisterActivityLifecycleCallbacks(callbacks)
            return
        }
        if (next.javaClass != hostActivityClass) return
        val replacedActivity = next !== currentActivity
        currentActivity = next
        bindPermissionLauncher(next)
        MobilePushRuntime.attach(
            this,
            resetListeners = replacedActivity,
        )
        handleNotificationTap(next.intent)
    }

    override fun load(webView: WebView) {
        super.load(webView)
        (webView.context as? Activity)?.let { currentActivity = it }
        if (lifecycleRegistered.compareAndSet(false, true)) {
            currentActivity.application.registerActivityLifecycleCallbacks(
                activityLifecycleCallbacks,
            )
        }
        runOnMainThread {
            bindPermissionLauncher(currentActivity)
        }
        MobilePushRuntime.attach(this, resetListeners = true)
        handleNotificationTap(currentActivity.intent)
    }

    override fun onNewIntent(intent: Intent) {
        if (!currentActivity.isDestroyed && !currentActivity.isFinishing) {
            MobilePushRuntime.attach(this)
        }
        handleNotificationTap(intent)
    }

    override fun onRestart(activity: AppCompatActivity) {
        currentActivity = activity
        bindPermissionLauncher(activity)
        MobilePushRuntime.attach(this)
        handleNotificationTap(activity.intent)
    }

    override fun onResume() {
        if (!currentActivity.isDestroyed && !currentActivity.isFinishing) {
            bindPermissionLauncher(currentActivity)
            MobilePushRuntime.attach(this)
        }
        handleNotificationTap(currentActivity.intent)
    }

    override fun onDestroy(activity: AppCompatActivity) {
        handleActivityDestroyed(activity)
    }

    @Command
    fun requestPermission(invoke: Invoke) {
        runOnMainThread {
            val liveActivity = currentActivity
            if (liveActivity.isDestroyed || liveActivity.isFinishing) {
                invoke.reject("Activity is unavailable for notification permission request.")
                return@runOnMainThread
            }
            if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) {
                val enabled =
                    NotificationManagerCompat.from(liveActivity)
                        .areNotificationsEnabled()
                resolvePermission(invoke, enabled)
                return@runOnMainThread
            }
            if (
                ContextCompat.checkSelfPermission(
                    liveActivity,
                    Manifest.permission.POST_NOTIFICATIONS,
                ) == PackageManager.PERMISSION_GRANTED
            ) {
                val enabled =
                    NotificationManagerCompat.from(liveActivity)
                        .areNotificationsEnabled()
                resolvePermission(invoke, enabled)
                return@runOnMainThread
            }
            val launcher = bindPermissionLauncher(liveActivity)
            if (launcher == null) {
                invoke.reject("Activity is unavailable for notification permission request.")
                return@runOnMainThread
            }
            pendingPermissionInvokes.add(invoke)
            if (permissionRequestInFlight) {
                return@runOnMainThread
            }
            permissionRequestInFlight = true
            try {
                launcher.launch(Manifest.permission.POST_NOTIFICATIONS)
            } catch (_: IllegalStateException) {
                rejectPendingPermissionInvokes(
                    "Notification permission request is unavailable.",
                )
            }
        }
    }

    @Command
    fun getToken(invoke: Invoke) {
        if (!isFirebaseInitialized()) {
            invoke.reject("FCM installation registration is unavailable.")
            return
        }
        val generation = MobilePushRuntime.beginRegistration()
        val registrationTask = try {
            FirebaseMessaging.getInstance().register()
        } catch (_: IllegalStateException) {
            MobilePushRuntime.disableRegistrationIfCurrent(generation)
            invoke.reject("FCM installation registration is unavailable.")
            return
        }
        val completed = AtomicBoolean(false)
        val handler = Handler(Looper.getMainLooper())
        val timeout = Runnable {
            if (completed.compareAndSet(false, true)) {
                invoke.reject("FCM registration request timed out.")
            }
        }
        handler.postDelayed(timeout, REGISTRATION_REQUEST_TIMEOUT_MILLIS)
        registrationTask.addOnCompleteListener { registration ->
            if (!MobilePushRuntime.isRegistrationCurrent(generation)) {
                settleCancelledRegistration(invoke, completed, handler, timeout)
                ensureUnregisteredWhenInactive()
                return@addOnCompleteListener
            }
            if (!registration.isSuccessful) {
                disableFailedRegistration(generation, unregisterOnDevice = false)
                settleUnavailableRegistration(invoke, completed, handler, timeout)
                return@addOnCompleteListener
            }
            val installationTask = try {
                FirebaseInstallations.getInstance().id
            } catch (_: IllegalStateException) {
                disableFailedRegistration(generation, unregisterOnDevice = true)
                settleUnavailableRegistration(invoke, completed, handler, timeout)
                return@addOnCompleteListener
            }
            installationTask.addOnCompleteListener { installation ->
                if (!MobilePushRuntime.isRegistrationCurrent(generation)) {
                    settleCancelledRegistration(invoke, completed, handler, timeout)
                    ensureUnregisteredWhenInactive()
                    return@addOnCompleteListener
                }
                if (!installation.isSuccessful) {
                    disableFailedRegistration(generation, unregisterOnDevice = true)
                    settleUnavailableRegistration(invoke, completed, handler, timeout)
                    return@addOnCompleteListener
                }
                val installationId = installation.result?.trim()
                if (
                    installationId.isNullOrEmpty() ||
                    installationId.length > MAX_INSTALLATION_ID_LENGTH ||
                    installationId.any { it.isWhitespace() || it.code < 0x20 || it.code == 0x7f }
                ) {
                    disableFailedRegistration(generation, unregisterOnDevice = true)
                    settleUnavailableRegistration(invoke, completed, handler, timeout)
                    return@addOnCompleteListener
                }
                val payload = registrationPayload(installationId)
                if (completed.compareAndSet(false, true)) {
                    handler.removeCallbacks(timeout)
                    invoke.resolve(payload)
                } else {
                    MobilePushRuntime.publish(EVENT_TOKEN_REFRESH, payload)
                }
            }
        }
    }

    @Command
    fun unregister(invoke: Invoke) {
        val generation = MobilePushRuntime.disableRegistration()
        if (!isFirebaseInitialized()) {
            invoke.reject("FCM unregistration is unavailable.")
            return
        }
        val unregisterTask = try {
            FirebaseMessaging.getInstance().unregister()
        } catch (_: IllegalStateException) {
            invoke.reject("FCM unregistration is unavailable.")
            return
        }
        val completed = AtomicBoolean(false)
        val handler = Handler(Looper.getMainLooper())
        val timeout = Runnable {
            if (completed.compareAndSet(false, true)) {
                invoke.reject("FCM unregistration request timed out.")
            }
        }
        handler.postDelayed(timeout, REGISTRATION_REQUEST_TIMEOUT_MILLIS)
        unregisterTask.addOnCompleteListener { task ->
            if (completed.compareAndSet(false, true)) {
                handler.removeCallbacks(timeout)
                if (task.isSuccessful) invoke.resolve()
                else invoke.reject("FCM unregistration failed.")
            }
            if (MobilePushRuntime.shouldRestoreAfterUnregister(generation)) {
                try {
                    if (isFirebaseInitialized()) {
                        FirebaseMessaging.getInstance().register()
                    }
                } catch (_: IllegalStateException) {
                    // Firebase is not initialized in this build.
                }
            }
        }
    }

    @Command
    fun activateEvent(invoke: Invoke) {
        val event = validatedEvent(invoke) ?: return
        runOnMainThread {
            MobilePushRuntime.activate(event, this)
            invoke.resolve()
        }
    }

    @Command
    fun deactivateEvent(invoke: Invoke) {
        val event = validatedEvent(invoke) ?: return
        runOnMainThread {
            MobilePushRuntime.deactivate(event, this)
            invoke.resolve()
        }
    }

    internal fun emit(event: String, payload: JSObject) {
        trigger(event, payload)
    }

    private fun resolvePermission(invoke: Invoke, granted: Boolean) {
        invoke.resolve(JSObject().apply { put("granted", granted) })
    }

    private fun settleCancelledRegistration(
        invoke: Invoke,
        completed: AtomicBoolean,
        handler: Handler,
        timeout: Runnable,
    ) {
        if (!completed.compareAndSet(false, true)) return
        handler.removeCallbacks(timeout)
        invoke.reject("FCM registration was cancelled.")
    }

    private fun settleUnavailableRegistration(
        invoke: Invoke,
        completed: AtomicBoolean,
        handler: Handler,
        timeout: Runnable,
    ) {
        if (!completed.compareAndSet(false, true)) return
        handler.removeCallbacks(timeout)
        invoke.reject("FCM installation registration is unavailable.")
    }

    private fun isFirebaseInitialized(): Boolean =
        FirebaseApp.getApps(currentActivity).isNotEmpty()

    private fun disableFailedRegistration(
        generation: Long,
        unregisterOnDevice: Boolean,
    ) {
        if (!MobilePushRuntime.disableRegistrationIfCurrent(generation)) return
        if (unregisterOnDevice) {
            ensureUnregisteredWhenInactive()
        }
    }

    private fun ensureUnregisteredWhenInactive() {
        if (!MobilePushRuntime.acceptsRegistrationEvents()) {
            val inactiveGeneration = MobilePushRuntime.currentRegistrationGeneration()
            try {
                if (isFirebaseInitialized()) {
                    FirebaseMessaging.getInstance().unregister()
                        .addOnCompleteListener {
                            if (MobilePushRuntime.shouldRestoreAfterUnregister(inactiveGeneration)) {
                                try {
                                    if (isFirebaseInitialized()) {
                                        FirebaseMessaging.getInstance().register()
                                    }
                                } catch (_: IllegalStateException) {
                                    // Firebase is not initialized in this build.
                                }
                            }
                        }
                }
            } catch (_: IllegalStateException) {
                // Firebase is not initialized in this build.
            }
        }
    }

    private fun validatedEvent(invoke: Invoke): String? {
        val event = invoke.parseArgs(PushEventRequest::class.java).event
        if (
            event != EVENT_NOTIFICATION_RECEIVED &&
            event != EVENT_NOTIFICATION_TAPPED &&
            event != EVENT_TOKEN_REFRESH
        ) {
            invoke.reject("Unsupported mobile push event.")
            return null
        }
        return event
    }

    private fun handleNotificationTap(intent: Intent?) {
        val current = intent ?: return
        if (current.getBooleanExtra(TAP_HANDLED_EXTRA, false)) return
        val extras = current.extras ?: return
        val isFirebaseNotification =
            extras.containsKey("google.message_id") ||
                extras.containsKey("gcm.message_id") ||
                extras.containsKey("google.c.a.e")
        if (!isFirebaseNotification) return
        current.putExtra(TAP_HANDLED_EXTRA, true)
        MobilePushRuntime.publish(
            EVENT_NOTIFICATION_TAPPED,
            notificationPayload(
                title = firstStringExtra(current, "gcm.n.title", "gcm.notification.title"),
                body = firstStringExtra(current, "gcm.n.body", "gcm.notification.body"),
                data = customData(extras.keySet().associateWith { extras.get(it) }),
                badge = firstIntExtra(current, "gcm.n.notification_count"),
                sound = firstStringExtra(current, "gcm.n.sound2", "gcm.n.sound"),
            ),
        )
    }
}

internal fun registrationPayload(installationId: String): JSObject =
    JSObject().apply {
        // The cross-provider bridge calls this opaque value `token`; for FCM
        // 25.1+ it is a Firebase Installation ID and is sent as message.fid.
        put("token", installationId)
        put("provider", "fcm")
        put("environment", "production")
    }

internal fun notificationPayload(
    title: String?,
    body: String?,
    data: JSObject,
    badge: Int?,
    sound: String?,
): JSObject =
    JSObject().apply {
        if (!title.isNullOrBlank()) put("title", title)
        if (!body.isNullOrBlank()) put("body", body)
        put("data", data)
        if (badge != null && badge >= 0) put("badge", badge)
        if (!sound.isNullOrBlank()) put("sound", sound)
    }

internal fun customData(values: Map<String, Any?>): JSObject =
    JSObject().apply {
        for ((key, value) in values) {
            if (isFirebaseInternalKey(key)) continue
            when (value) {
                is String, is Boolean, is Int, is Long, is Double, is Float -> put(key, value)
            }
        }
    }

private fun isFirebaseInternalKey(key: String): Boolean =
    key.startsWith("google.") ||
        key.startsWith("gcm.") ||
        key == "from" ||
        key == "collapse_key" ||
        key == "message_type" ||
        key == TAP_HANDLED_EXTRA

private fun firstStringExtra(intent: Intent, vararg keys: String): String? {
    for (key in keys) {
        val value = intent.extras?.get(key)
        if (value is String && value.isNotBlank()) return value
    }
    return null
}

private fun firstIntExtra(intent: Intent, vararg keys: String): Int? {
    for (key in keys) {
        val value = intent.extras?.get(key)
        when (value) {
            is Int -> return value
            is Number -> return value.toInt()
            is String -> value.toIntOrNull()?.let { return it }
        }
    }
    return null
}
