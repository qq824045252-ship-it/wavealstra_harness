package com.mybuddy.remote

import android.content.ActivityNotFoundException
import android.content.ContentValues
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.Environment
import android.provider.MediaStore
import android.webkit.MimeTypeMap
import androidx.core.content.FileProvider
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import org.json.JSONObject
import java.io.File
import java.io.FileOutputStream
import java.io.IOException
import java.io.InputStream
import java.io.OutputStream
import java.net.HttpURLConnection
import java.net.URL
import java.util.Locale
import java.util.concurrent.Executors

@CapacitorPlugin(name = "RemoteFile")
class RemoteFilePlugin : Plugin() {

    companion object {
        private const val DEFAULT_MAX_BYTES = 50L * 1024L * 1024L
        private const val CACHE_DIR_NAME = "remote-files"
        private const val MAX_CACHED_FILES = 24
        private const val CONNECT_TIMEOUT_MS = 15_000
        private const val READ_TIMEOUT_MS = 60_000
        private const val BUFFER_SIZE = 16 * 1024
    }

    private val executor = Executors.newSingleThreadExecutor()

    override fun handleOnDestroy() {
        executor.shutdownNow()
        super.handleOnDestroy()
    }

    @PluginMethod
    fun downloadFile(call: PluginCall) {
        val rawUrl = call.getString("url")?.trim()
        val token = call.getString("token")?.trim()
        val rawFileName = call.getString("fileName")?.trim()
        val rawMimeType = call.getString("mimeType")?.trim()
        val action = call.getString("action")?.trim()?.lowercase(Locale.US) ?: "open"
        // PluginCall.getLong 只接受 Long 实例，JS 的 50MB 整数经 JSON 会变成 Integer；
        // 用 optLong 做数值强转，改共享上限时安卓端才不会静默沿用旧值。
        val maxBytes = call.data.optLong("maxBytes", DEFAULT_MAX_BYTES).takeIf { it > 0 } ?: DEFAULT_MAX_BYTES

        if (rawUrl.isNullOrEmpty() || token.isNullOrEmpty()) {
            call.reject("缺少下载地址或设备凭据")
            return
        }
        val parsedUrl = try {
            URL(rawUrl)
        } catch (_: Exception) {
            call.reject("下载地址格式无效")
            return
        }
        if (parsedUrl.protocol != "http" && parsedUrl.protocol != "https") {
            call.reject("不支持的下载协议")
            return
        }
        if (action != "open" && action != "save" && action != "share") {
            call.reject("不支持的文件操作：$action")
            return
        }

        val safeName = sanitizeFileName(rawFileName ?: "download")
        val resolvedMime = resolveMimeType(safeName, rawMimeType)

        executor.execute {
            var connection: HttpURLConnection? = null
            try {
                connection = (parsedUrl.openConnection() as HttpURLConnection).apply {
                    requestMethod = "GET"
                    instanceFollowRedirects = false
                    connectTimeout = CONNECT_TIMEOUT_MS
                    readTimeout = READ_TIMEOUT_MS
                    useCaches = false
                    setRequestProperty("Authorization", "Bearer $token")
                }

                val status = connection.responseCode
                if (status !in 200..299) {
                    val serverMsg = readServerError(connection)
                    val fallback = when (status) {
                        401 -> "设备认证已失效，请重新连接"
                        404 -> "文件不存在或已被移除"
                        409 -> "文件已更新，请刷新后重试"
                        413 -> "文件超过 ${limitLabel(maxBytes)} 下载限制"
                        in 300..399 -> "下载被重定向拦截"
                        else -> "文件下载失败（HTTP $status）"
                    }
                    call.reject(serverMsg ?: fallback)
                    return@execute
                }

                val contentLength = connection.contentLengthLong
                if (contentLength > maxBytes) {
                    call.reject("文件超过 ${limitLabel(maxBytes)} 下载限制")
                    return@execute
                }

                val responseMime = connection.contentType
                    ?.substringBefore(';')
                    ?.trim()
                    ?.takeIf { it.isNotEmpty() && it != "application/octet-stream" }
                val finalMime = responseMime ?: resolvedMime

                val input = connection.inputStream
                when (action) {
                    "save" -> {
                        val saved = saveToDownloads(input, safeName, finalMime, maxBytes)
                        call.resolve(JSObject().apply {
                            put("fileName", saved.fileName)
                            put("savedPath", saved.displayPath)
                            put("bytes", saved.bytes)
                        })
                    }
                    "open", "share" -> {
                        val cached = saveToCache(input, safeName, maxBytes)
                        val uri = FileProvider.getUriForFile(
                            context,
                            "${context.packageName}.fileprovider",
                            cached.file
                        )
                        activity.runOnUiThread {
                            try {
                                if (action == "share") {
                                    launchShareIntent(uri, finalMime, safeName)
                                } else {
                                    launchOpenIntent(uri, finalMime, safeName)
                                }
                                call.resolve(JSObject().apply {
                                    put("fileName", safeName)
                                    put("bytes", cached.bytes)
                                })
                            } catch (error: Exception) {
                                call.reject(error.message ?: "无法打开该文件", error)
                            }
                        }
                    }
                }
            } catch (error: SizeLimitExceededException) {
                call.reject(error.message ?: "文件超过 ${limitLabel(maxBytes)} 下载限制")
            } catch (error: Exception) {
                call.reject(error.message ?: "文件下载失败", error)
            } finally {
                connection?.disconnect()
            }
        }
    }

    private class SizeLimitExceededException(message: String) : IOException(message)
    private data class SavedFileResult(val fileName: String, val displayPath: String, val bytes: Long)
    private data class CachedFileResult(val file: File, val bytes: Long)

    private fun copyWithLimit(input: InputStream, output: OutputStream, maxBytes: Long): Long {
        val buffer = ByteArray(BUFFER_SIZE)
        var total = 0L
        while (true) {
            val read = input.read(buffer)
            if (read == -1) break
            total += read
            if (total > maxBytes) {
                throw SizeLimitExceededException("文件超过 ${limitLabel(maxBytes)} 下载限制")
            }
            output.write(buffer, 0, read)
        }
        output.flush()
        return total
    }

    private fun limitLabel(maxBytes: Long): String {
        val mb = maxBytes / (1024L * 1024L)
        return "${if (mb > 0) mb else 1} MB"
    }

    private fun saveToDownloads(
        input: InputStream,
        fileName: String,
        mimeType: String,
        maxBytes: Long,
    ): SavedFileResult {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            val resolver = context.contentResolver
            val relativePath = Environment.DIRECTORY_DOWNLOADS + "/MyBuddy"
            val values = ContentValues().apply {
                put(MediaStore.Downloads.DISPLAY_NAME, fileName)
                put(MediaStore.Downloads.MIME_TYPE, mimeType)
                put(MediaStore.Downloads.RELATIVE_PATH, relativePath)
                put(MediaStore.Downloads.IS_PENDING, 1)
            }
            val uri = resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values)
                ?: throw IOException("无法创建下载文件")
            try {
                val bytes = resolver.openOutputStream(uri)?.use { out ->
                    input.use { copyWithLimit(it, out, maxBytes) }
                } ?: throw IOException("无法写入下载目录")
                val done = ContentValues().apply { put(MediaStore.Downloads.IS_PENDING, 0) }
                resolver.update(uri, done, null, null)
                return SavedFileResult(fileName, "$relativePath/$fileName", bytes)
            } catch (error: Exception) {
                resolver.delete(uri, null, null)
                throw error
            }
        }

        val dir = context.getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS) ?: context.cacheDir
        if (!dir.exists()) dir.mkdirs()
        val outFile = uniqueFile(dir, fileName)
        try {
            val bytes = FileOutputStream(outFile).use { out ->
                input.use { copyWithLimit(it, out, maxBytes) }
            }
            return SavedFileResult(outFile.name, outFile.absolutePath, bytes)
        } catch (error: Exception) {
            outFile.delete()
            throw error
        }
    }

    private fun saveToCache(input: InputStream, fileName: String, maxBytes: Long): CachedFileResult {
        val dir = File(context.cacheDir, CACHE_DIR_NAME)
        if (!dir.exists()) dir.mkdirs()
        pruneCacheDir(dir)
        val outFile = File(dir, "${System.currentTimeMillis()}_$fileName")
        try {
            val bytes = FileOutputStream(outFile).use { out ->
                input.use { copyWithLimit(it, out, maxBytes) }
            }
            return CachedFileResult(outFile, bytes)
        } catch (error: Exception) {
            outFile.delete()
            throw error
        }
    }

    private fun pruneCacheDir(dir: File) {
        val existing = dir.listFiles()?.sortedByDescending { it.lastModified() } ?: return
        if (existing.size < MAX_CACHED_FILES) return
        existing.drop(MAX_CACHED_FILES - 1).forEach { it.delete() }
    }

    private fun launchOpenIntent(uri: Uri, mimeType: String, fileName: String) {
        val viewIntent = Intent(Intent.ACTION_VIEW).apply {
            setDataAndType(uri, mimeType)
            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK)
        }
        try {
            context.startActivity(viewIntent)
        } catch (_: ActivityNotFoundException) {
            // 手机未安装可直接打开该格式的应用时，降级为系统分享/打开方式选择器
            launchShareIntent(uri, mimeType, fileName)
        }
    }

    private fun launchShareIntent(uri: Uri, mimeType: String, fileName: String) {
        val sendIntent = Intent(Intent.ACTION_SEND).apply {
            type = mimeType
            putExtra(Intent.EXTRA_STREAM, uri)
            putExtra(Intent.EXTRA_SUBJECT, fileName)
            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        }
        val chooser = Intent.createChooser(sendIntent, fileName).apply {
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        }
        context.startActivity(chooser)
    }

    private fun readServerError(connection: HttpURLConnection): String? {
        return try {
            val stream = connection.errorStream ?: return null
            val body = stream.bufferedReader(Charsets.UTF_8).use { it.readText() }
            val json = JSONObject(body)
            json.optJSONObject("error")?.optString("message")?.takeIf { it.isNotBlank() }
                ?: json.optString("message").takeIf { it.isNotBlank() }
        } catch (_: Exception) {
            null
        }
    }

    private fun sanitizeFileName(raw: String): String {
        val base = raw.replace('\\', '/').substringAfterLast('/')
            .replace(Regex("[\\u0000-\\u001F<>:\"|?*]"), "_")
            .trim()
            .trimStart('.')
        val safe = if (base.isEmpty() || base == "." || base == "..") "download" else base
        return if (safe.length <= 120) safe else safe.take(120)
    }

    private fun resolveMimeType(fileName: String, supplied: String?): String {
        val cleanSupplied = supplied?.substringBefore(';')?.trim()
        if (!cleanSupplied.isNullOrEmpty() && cleanSupplied != "application/octet-stream") {
            return cleanSupplied
        }
        val ext = fileName.substringAfterLast('.', "").lowercase(Locale.US)
        if (ext.isNotEmpty()) {
            MimeTypeMap.getSingleton().getMimeTypeFromExtension(ext)?.let { return it }
        }
        return "application/octet-stream"
    }

    private fun uniqueFile(dir: File, fileName: String): File {
        var candidate = File(dir, fileName)
        if (!candidate.exists()) return candidate
        val dot = fileName.lastIndexOf('.')
        val stem = if (dot > 0) fileName.substring(0, dot) else fileName
        val ext = if (dot > 0) fileName.substring(dot) else ""
        for (i in 1..999) {
            candidate = File(dir, "$stem ($i)$ext")
            if (!candidate.exists()) return candidate
        }
        return File(dir, "${System.currentTimeMillis()}_$fileName")
    }
}
