{{/*
Expand the name of the chart.
*/}}
{{- define "kaiju.name" -}}
{{- default .Chart.Name .Values.nameOverride | trunc 63 | trimSuffix "-" }}
{{- end }}

{{/*
Create a default fully qualified app name.
*/}}
{{- define "kaiju.fullname" -}}
{{- if .Values.fullnameOverride }}
{{- .Values.fullnameOverride | trunc 63 | trimSuffix "-" }}
{{- else }}
{{- $name := default .Chart.Name .Values.nameOverride }}
{{- if contains $name .Release.Name }}
{{- .Release.Name | trunc 63 | trimSuffix "-" }}
{{- else }}
{{- printf "%s-%s" .Release.Name $name | trunc 63 | trimSuffix "-" }}
{{- end }}
{{- end }}
{{- end }}

{{/*
Create chart name and version as used by the chart label.
*/}}
{{- define "kaiju.chart" -}}
{{- printf "%s-%s" .Chart.Name .Chart.Version | replace "+" "_" | trunc 63 | trimSuffix "-" }}
{{- end }}

{{/*
Common labels
*/}}
{{- define "kaiju.labels" -}}
helm.sh/chart: {{ include "kaiju.chart" . }}
{{ include "kaiju.selectorLabels" . }}
{{- if .Chart.AppVersion }}
app.kubernetes.io/version: {{ .Chart.AppVersion | quote }}
{{- end }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
app.kubernetes.io/part-of: kaiju
{{- end }}

{{/*
Selector labels
*/}}
{{- define "kaiju.selectorLabels" -}}
app.kubernetes.io/name: {{ include "kaiju.name" . }}
app.kubernetes.io/instance: {{ .Release.Name }}
{{- end }}

{{/*
Component-specific labels
*/}}
{{- define "kaiju.componentLabels" -}}
{{ include "kaiju.labels" .context }}
app.kubernetes.io/component: {{ .component }}
{{- end }}

{{- define "kaiju.componentSelectorLabels" -}}
{{ include "kaiju.selectorLabels" .context }}
app.kubernetes.io/component: {{ .component }}
{{- end }}

{{/*
ServiceAccount name
*/}}
{{- define "kaiju.serviceAccountName" -}}
{{- if .Values.serviceAccount.create }}
{{- default (include "kaiju.fullname" .) .Values.serviceAccount.name }}
{{- else }}
{{- default "default" .Values.serviceAccount.name }}
{{- end }}
{{- end }}

{{/*
Secret name
*/}}
{{- define "kaiju.secretName" -}}
{{- default (printf "%s-secrets" (include "kaiju.fullname" .)) .Values.secrets.existingSecret }}
{{- end }}

{{/*
PostgreSQL connection URL (uses $(POSTGRES_PASSWORD) env expansion when bundled)
*/}}
{{- define "kaiju.databaseUrl" -}}
{{- if .Values.postgresql.enabled }}
{{- printf "postgres://%s:$(POSTGRES_PASSWORD)@%s-postgres:%v/%s" .Values.postgresql.auth.username (include "kaiju.fullname" .) .Values.postgresql.service.port .Values.postgresql.auth.database }}
{{- else }}
{{- .Values.postgresql.externalUrl }}
{{- end }}
{{- end }}

{{/*
Redis connection URL (empty when disabled and no externalUrl is set)
*/}}
{{- define "kaiju.redisUrl" -}}
{{- if .Values.redis.enabled }}
{{- printf "redis://%s-redis:%v" (include "kaiju.fullname" .) .Values.redis.service.port }}
{{- else }}
{{- .Values.redis.externalUrl | default "" }}
{{- end }}
{{- end }}
