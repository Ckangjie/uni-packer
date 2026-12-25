<template>
  <div class="card env-status-card">
    <div class="card-title flex justify-between items-center mb-3.5 pb-2">
      <span>🛠️ 底层环境检测</span>
      <span :class="['badge', overallBadgeClass]">{{ overallStatusText }}</span>
    </div>

    <div class="status-list grid grid-cols-2 gap-3 <md:grid-cols-1">
      <!-- JDK -->
      <div class="status-item flex justify-between items-center p-2.5 gap-3">
        <div class="status-info min-w-0 flex-1">
          <div class="status-label">JDK 运行环境 (需 JDK 17)</div>
          <div class="status-detail" :title="envData?.jdk?.path">
            {{ envData?.jdk?.ok ? envData.jdk.path : (envData?.jdk?.error ?? '未检测到 JDK 17，请安装并配置环境变量') }}
          </div>
        </div>
        <div class="status-actions flex items-center gap-2 flex-shrink-0">
          <button
            v-if="!isJdkReady"
            class="btn-action-xs btn-jdk-download"
            title="通过系统默认浏览器打开 Adoptium JDK 17 官方下载网页"
            @click="handleDownloadJdk"
          >
            🌐 下载 JDK
          </button>
          <button
            class="btn-action-xs btn-action-guide"
            title="查看 JDK 17 安装、下载通道与环境变量配置图文指引"
            @click="handleViewJdkGuide"
          >
            📖 配置文档
          </button>
          <span :class="['badge', isJdkReady ? 'badge-ok' : 'badge-err']">
            {{ isJdkReady ? (envData?.jdk?.version ? `v${envData.jdk.version}` : '就绪') : '异常' }}
          </span>
        </div>
      </div>

      <!-- Android SDK -->
      <div class="status-item flex justify-between items-center p-2.5 gap-3">
        <div class="status-info min-w-0 flex-1">
          <div class="status-label">Android SDK (MVP 打包套件)</div>
          <div class="status-detail" :title="sdkDetailText">
            {{ sdkDetailText }}
          </div>
          <div v-if="isDownloadingSdk" class="progress-bar-wrap mt-1 w-full">
            <div class="progress-bar-track">
              <div class="progress-bar-fill" :style="{ width: `${sdkDownloadPercent}%` }"></div>
            </div>
          </div>
        </div>
        <div class="status-actions flex items-center gap-2 flex-shrink-0">
          <button
            v-if="!isSdkReady && !isDownloadingSdk"
            class="btn-action-xs"
            @click="handleDownloadSdk"
          >
            ⬇️ 一键补全
          </button>
          <span v-if="isDownloadingSdk" class="status-loading-text">
            {{ sdkDownloadPercent }}%
          </span>
          <span :class="['badge', isSdkReady ? 'badge-ok' : 'badge-err']">
            {{ isSdkReady ? '就绪' : '缺失' }}
          </span>
        </div>
      </div>

      <!-- Android 宿主壳工程 -->
      <div class="status-item flex justify-between items-center p-2.5 gap-3">
        <div class="status-info min-w-0 flex-1">
          <div class="status-label">Android 宿主壳工程</div>
          <div class="status-detail" :title="envData?.shell?.path">
            {{ envData?.shell?.ok ? envData.shell.path : '未检测到壳工程目录' }}
          </div>
        </div>
        <span :class="['badge', envData?.shell?.ok ? 'badge-ok' : 'badge-err']">
          {{ envData?.shell?.ok ? '就绪' : '缺失' }}
        </span>
      </div>

      <!-- Gradle 命令行 -->
      <div class="status-item flex justify-between items-center p-2.5 gap-3">
        <div class="status-info min-w-0 flex-1">
          <div class="status-label">Gradle 命令行</div>
          <div class="status-detail" :title="gradleDetailText">
            {{ gradleDetailText }}
          </div>
          <div v-if="isDownloadingGradle" class="progress-bar-wrap mt-1 w-full">
            <div class="progress-bar-track">
              <div class="progress-bar-fill" :style="{ width: `${gradleDownloadPercent}%` }"></div>
            </div>
          </div>
        </div>
        <div class="status-actions flex items-center gap-2 flex-shrink-0">
          <button
            v-if="!isGradleReady && !isDownloadingGradle"
            class="btn-action-xs"
            @click="handleDownloadGradle"
          >
            ⬇️ 一键补全
          </button>
          <span v-if="isDownloadingGradle" class="status-loading-text">
            {{ gradleDownloadPercent }}%
          </span>
          <span :class="['badge', isGradleReady ? 'badge-ok' : 'badge-err']">
            {{ isGradleReady ? (envData?.gradle?.isWrapper ? 'Gradle Wrapper' : '已就绪') : '缺失' }}
          </span>
        </div>
      </div>

      <!-- DCloud 基座核心 AAR -->
      <div class="status-item flex justify-between items-center p-2.5 gap-3">
        <div class="status-info min-w-0 flex-1">
          <div class="status-label">DCloud 基座核心 AAR</div>
          <div class="status-detail" :title="aarDetailText">
            {{ aarDetailText }}
          </div>
          <div v-if="isDownloadingAar" class="progress-bar-wrap mt-1 w-full">
            <div class="progress-bar-track">
              <div class="progress-bar-fill" :style="{ width: `${aarDownloadPercent}%` }"></div>
            </div>
          </div>
        </div>
        <div class="status-actions flex items-center gap-2 flex-shrink-0">
          <button
            v-if="!hasAar && !isDownloadingAar"
            class="btn-action-xs"
            @click="handleDownloadAar"
          >
            ⬇️ 一键补全
          </button>
          <span v-if="isDownloadingAar" class="status-loading-text">
            {{ aarDownloadPercent }}%
          </span>
          <span :class="['badge', hasAar ? 'badge-ok' : 'badge-warn']">
            {{ hasAar ? '已就绪' : '需放 AAR' }}
          </span>
        </div>
      </div>

      <!-- uni-app x (Vapor) 宿主壳工程 -->
      <div class="status-item flex justify-between items-center p-2.5 gap-3">
        <div class="status-info min-w-0 flex-1">
          <div class="status-label">uni-app x 宿主壳工程 (Vapor)</div>
          <div class="status-detail" :title="envData?.uniappxShell?.path">
            {{ envData?.uniappxShell?.ok ? `${envData.uniappxShell.path} (${envData?.uniappxAar?.count ?? 0} AAR)` : '未检测到 uni-app x 壳工程目录' }}
          </div>
        </div>
        <span :class="['badge', envData?.uniappxShell?.ok && envData?.uniappxAar?.ok ? 'badge-ok' : 'badge-warn']">
          {{ envData?.uniappxShell?.ok && envData?.uniappxAar?.ok ? '就绪' : '未配置' }}
        </span>
      </div>
    </div>
  </div>
</template>

<script setup>
import { ref, computed, onMounted, onUnmounted } from 'vue'
import {
  downloadAarLibsApi,
  listenAarProgress,
  downloadAndroidSdkApi,
  listenSdkProgress,
  downloadGradleWrapperApi,
  listenGradleProgress,
  openUrlApi
} from '@/api/workbench.js'

const props = defineProps({
  envData: {
    type: Object,
    default: () => ({})
  },
  isLoading: {
    type: Boolean,
    default: false
  }
})

const emit = defineEmits(['copy', 'refresh-env', 'navigate-guide'])

const isDownloadingAar = ref(false)
const aarDownloadPercent = ref(0)
const aarDownloadText = ref('')

const isDownloadingSdk = ref(false)
const sdkDownloadPercent = ref(0)
const sdkDownloadText = ref('')

const isDownloadingGradle = ref(false)
const gradleDownloadPercent = ref(0)
const gradleDownloadText = ref('')

let unlistenAar = null
let unlistenSdk = null
let unlistenGradle = null

const isJdkReady = computed(() => {
  return Boolean(props.envData?.jdk?.ok)
})

const isSdkReady = computed(() => {
  return Boolean(props.envData?.sdk?.ok)
})

const sdkDetailText = computed(() => {
  if (isDownloadingSdk.value && sdkDownloadText.value) {
    return sdkDownloadText.value
  }
  if (isSdkReady.value) {
    return props.envData?.sdk?.path || '已就绪'
  }
  return props.envData?.sdk?.error ?? '未检测到 Android SDK，可一键补全'
})

const isGradleReady = computed(() => {
  return Boolean(props.envData?.gradle?.ok)
})

const gradleDetailText = computed(() => {
  if (isDownloadingGradle.value && gradleDownloadText.value) {
    return gradleDownloadText.value
  }
  if (isGradleReady.value) {
    return props.envData?.gradle?.path || (props.envData?.gradle?.isWrapper ? 'Gradle Wrapper (已就绪)' : '已就绪')
  }
  return props.envData?.gradle?.error ?? '未检测到 Gradle，可一键补全 Wrapper'
})

const aarCount = computed(() => {
  return props.envData?.aar?.files?.length ?? 0
})

const hasAar = computed(() => {
  return Boolean(props.envData?.aar?.ok && aarCount.value > 0)
})

const aarDetailText = computed(() => {
  if (isDownloadingAar.value && aarDownloadText.value) {
    return aarDownloadText.value
  }
  if (hasAar.value) {
    return `已检测到 ${aarCount.value} 个核心库 (app/libs/*.aar)`
  }
  return '⚠️ 缺失核心库，可一键自动补全'
})

const isAllReady = computed(() => {
  if (props.envData?.overallOk !== undefined) {
    return Boolean(props.envData.overallOk)
  }
  return Boolean(
    props.envData?.jdk?.ok &&
    isSdkReady.value &&
    props.envData?.shell?.ok &&
    isGradleReady.value &&
    hasAar.value
  )
})

const overallStatusText = computed(() => {
  if (props.isLoading) return '检测中...'
  return isAllReady.value ? '核心环境就绪' : '部分环境缺失'
})

const overallBadgeClass = computed(() => {
  if (props.isLoading) return 'badge-warn'
  return isAllReady.value ? 'badge-ok' : 'badge-err'
})

function handleCopy(text) {
  if (text) emit('copy', text)
}

async function handleDownloadAar() {
  if (isDownloadingAar.value) return
  isDownloadingAar.value = true
  aarDownloadPercent.value = 0
  aarDownloadText.value = '准备下载 DCloud 核心库...'
  try {
    const res = await downloadAarLibsApi()
    if (res?.success) {
      emit('refresh-env')
    } else {
      aarDownloadText.value = res?.error ?? '下载失败'
    }
  } catch (err) {
    aarDownloadText.value = err?.message ?? '下载异常'
  } finally {
    setTimeout(() => {
      isDownloadingAar.value = false
      aarDownloadText.value = ''
    }, 2000)
  }
}

async function handleDownloadSdk() {
  if (isDownloadingSdk.value) return
  isDownloadingSdk.value = true
  sdkDownloadPercent.value = 0
  sdkDownloadText.value = '准备下载 Android SDK 套件...'
  try {
    const res = await downloadAndroidSdkApi()
    if (res?.success) {
      emit('refresh-env')
    } else {
      sdkDownloadText.value = res?.error ?? '下载失败'
    }
  } catch (err) {
    sdkDownloadText.value = err?.message ?? '下载异常'
  } finally {
    setTimeout(() => {
      isDownloadingSdk.value = false
      sdkDownloadText.value = ''
    }, 2000)
  }
}

async function handleDownloadGradle() {
  if (isDownloadingGradle.value) return
  isDownloadingGradle.value = true
  gradleDownloadPercent.value = 0
  gradleDownloadText.value = '准备配置 Gradle 极速环境...'
  try {
    const res = await downloadGradleWrapperApi()
    if (res?.success) {
      emit('refresh-env')
    } else {
      gradleDownloadText.value = res?.error ?? '补全失败'
    }
  } catch (err) {
    gradleDownloadText.value = err?.message ?? '补全异常'
  } finally {
    setTimeout(() => {
      isDownloadingGradle.value = false
      gradleDownloadText.value = ''
    }, 2000)
  }
}

function handleDownloadJdk() {
  openUrlApi('https://adoptium.net/temurin/releases/?version=17')
}

function handleViewJdkGuide() {
  emit('navigate-guide', 'jdk')
}

onMounted(async () => {
  try {
    unlistenAar = await listenAarProgress((payload) => {
      if (payload) {
        aarDownloadPercent.value = payload.percent ?? 0
        if (payload.text) aarDownloadText.value = payload.text
      }
    })
    unlistenSdk = await listenSdkProgress((payload) => {
      if (payload) {
        sdkDownloadPercent.value = payload.percent ?? 0
        if (payload.text) sdkDownloadText.value = payload.text
      }
    })
    unlistenGradle = await listenGradleProgress((payload) => {
      if (payload) {
        gradleDownloadPercent.value = payload.percent ?? 0
        if (payload.text) gradleDownloadText.value = payload.text
      }
    })
  } catch (err) {
    console.error('监听下载进度失败:', err)
  }
})

onUnmounted(() => {
  if (typeof unlistenAar === 'function') unlistenAar()
  if (typeof unlistenSdk === 'function') unlistenSdk()
  if (typeof unlistenGradle === 'function') unlistenGradle()
})
</script>

<style lang="scss" scoped>
.env-status-card {
  .status-item {
    background: rgba(255, 255, 255, 0.02);
    border: 1px solid var(--card-border);
    border-radius: 6px;
  }

  .status-label {
    font-size: 12px;
    color: var(--text-bright);
    font-weight: 500;
  }

  .status-detail {
    font-size: 11px;
    color: var(--text-muted);
    font-family: monospace;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    margin-top: 2px;
  }

  .btn-action-xs {
    padding: 2px 8px;
    font-size: 11px;
    background: #2563eb;
    color: #ffffff;
    border: none;
    border-radius: 4px;
    cursor: pointer;
    font-weight: 500;
    transition: background-color 0.15s ease;
    white-space: nowrap;

    &:hover {
      background: #1d4ed8;
    }

    &.btn-action-guide {
      background: #21262d;
      color: var(--text-bright);
      border: 1px solid var(--card-border);

      &:hover {
        background: #30363d;
        border-color: #8b949e;
      }
    }
  }

  .status-loading-text {
    font-size: 11px;
    color: var(--primary, #3b82f6);
    font-family: monospace;
    font-weight: 600;
  }

  .progress-bar-track {
    height: 3px;
    background: rgba(255, 255, 255, 0.1);
    border-radius: 2px;
    overflow: hidden;
  }

  .progress-bar-fill {
    height: 100%;
    background: #3b82f6;
    transition: width 0.2s ease;
  }
}
</style>
