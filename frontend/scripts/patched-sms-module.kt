package expo.modules.androidsmssender

import android.Manifest
import android.content.ContentValues
import android.content.Context
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.provider.Telephony
import android.telephony.SmsManager
import android.telephony.SubscriptionManager
import androidx.core.content.ContextCompat
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import expo.modules.kotlin.Promise
import com.google.gson.Gson

class ExpoAndroidSmsSenderModule : Module() {
  override fun definition() = ModuleDefinition {
    Name("ExpoAndroidSmsSender")

    AsyncFunction("getSimCards") { promise: Promise ->
      val context = appContext.reactContext ?: return@AsyncFunction

      if (ContextCompat.checkSelfPermission(context, Manifest.permission.READ_PHONE_STATE) != PackageManager.PERMISSION_GRANTED) {
        promise.reject("PERMISSION_DENIED", "Permission not granted to access SIM card info.", null)
        return@AsyncFunction
      }

      try {
        val subscriptionManager = context.getSystemService(Context.TELEPHONY_SUBSCRIPTION_SERVICE) as SubscriptionManager
        val activeSubscriptions = subscriptionManager.activeSubscriptionInfoList

        val simCards = activeSubscriptions?.map { info ->
          SimCard(
            info.subscriptionId,
            info.displayName.toString(),
            info.carrierName.toString(),
            if (info.simSlotIndex == SubscriptionManager.INVALID_SIM_SLOT_INDEX) null else info.simSlotIndex
          )
        } ?: emptyList()

        promise.resolve(Gson().toJson(simCards))
      } catch (e: Exception) {
        promise.reject("ERROR", "Failed to retrieve SIM card info: ${e.message}", e)
      }
    }

    AsyncFunction("sendSms") { phoneNumber: String, message: String, simCardId: Int?, promise: Promise ->
      val context = appContext.reactContext ?: return@AsyncFunction

      if (ContextCompat.checkSelfPermission(context, Manifest.permission.SEND_SMS) != PackageManager.PERMISSION_GRANTED) {
        promise.reject("PERMISSION_DENIED", "Permission not granted to send SMS.", null)
        return@AsyncFunction
      }

      val smsManager: SmsManager = try {
        getSmsManager(context, simCardId)
      } catch (e: Exception) {
        promise.reject("SIM_ERROR", "Could not get SMS manager: ${e.message}", e)
        return@AsyncFunction
      }

      try {
        // Fire-and-forget: split for long messages, no PendingIntent (broadcast unreliable on MIUI/Xiaomi)
        val parts = smsManager.divideMessage(message)
        if (parts.size > 1) {
          smsManager.sendMultipartTextMessage(phoneNumber, null, parts, null, null)
        } else {
          smsManager.sendTextMessage(phoneNumber, null, message, null, null)
        }
        // Best-effort write to the system Messages database
        saveSentSmsToInbox(context, phoneNumber, message)
        // Resolve immediately — the carrier handles actual delivery beyond our control
        promise.resolve(null)
      } catch (e: IllegalArgumentException) {
        promise.reject("INVALID_ARGUMENTS", "Invalid phone number or message: ${e.message}", e)
      } catch (e: SecurityException) {
        promise.reject("PERMISSION_DENIED", "Security exception: ${e.message}", e)
      } catch (e: UnsupportedOperationException) {
        promise.reject("NOT_SUPPORTED", "Sending SMS is not supported on your device", e)
      } catch (e: Exception) {
        promise.reject("ERROR", "Failed to send SMS: ${e.message ?: e.javaClass.simpleName}", e)
      }
    }
  }

  private fun getSmsManager(context: Context, simCardId: Int?): SmsManager {
    return if (simCardId == null) {
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
        context.getSystemService(SmsManager::class.java)
      } else {
        @Suppress("DEPRECATION")
        SmsManager.getDefault()
      }
    } else if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
      context.getSystemService(SmsManager::class.java).createForSubscriptionId(simCardId)
    } else {
      @Suppress("DEPRECATION")
      SmsManager.getSmsManagerForSubscriptionId(simCardId)
    }
  }

  private fun saveSentSmsToInbox(context: Context, phoneNumber: String, message: String) {
    try {
      val values = ContentValues().apply {
        put(Telephony.Sms.ADDRESS, phoneNumber)
        put(Telephony.Sms.BODY, message)
        put(Telephony.Sms.DATE, System.currentTimeMillis())
        put(Telephony.Sms.DATE_SENT, System.currentTimeMillis())
        put(Telephony.Sms.READ, 1)
        put(Telephony.Sms.SEEN, 1)
        put(Telephony.Sms.TYPE, Telephony.Sms.MESSAGE_TYPE_SENT)
      }
      context.contentResolver.insert(Uri.parse("content://sms/sent"), values)
    } catch (e: Exception) {
      // Silently ignore — non-default SMS apps may be denied. SMS already dispatched.
    }
  }
}
