<#
  Corre migraciones de Sequelize contra un entorno elegido a propósito.

  Por qué existe: config/config.js usa las mismas variables DB_* para
  development, test y production, así que `--env production` no cambia el
  destino. El destino lo decide únicamente DB_HOST/DB_PORT/DB_NAME. Con las
  credenciales de Railway dentro de .env, qué base recibía una migración
  dependía de cuál bloque estuviera descomentado: un estado invisible.

  La contraseña se teclea en un prompt oculto, así que no pasa por la línea de
  comandos ni queda en ConsoleHost_history.txt.

  dotenv NO sobrescribe variables que ya existen en el entorno (comprobado con
  la 16.4.5 del proyecto), así que lo que se inyecta aquí gana sobre .env sin
  tocar una línea de código.

  Uso:
    npm run migrate:env                      menú
    npm run migrate:env -- staging
    npm run migrate:env -- production
    npm run migrate:env -- staging status    solo ver qué hay pendiente
    npm run migrate:env -- staging migrate:undo
    npm run migrate:env -- staging seed 20261103123000-insert-variant-catalog.js
    npm run migrate:env -- staging rag:load   FAQ y fichas desde rag/ (ver el script)
    npm run migrate:env -- staging rag:load -Prune   además borra lo que ya no está en rag/
#>
[CmdletBinding()]
param(
	[Parameter(Position = 0)]
	[ValidateSet('local', 'staging', 'production')]
	[string]$Environment,

	[Parameter(Position = 1)]
	[ValidateSet('migrate', 'migrate:undo', 'seed', 'seed:all', 'status', 'rag:load')]
	[string]$Command = 'migrate',

	# Solo para 'seed': el archivo de seeders/ que se va a correr
	[Parameter(Position = 2)]
	[string]$Seeder,

	# Solo para 'rag:load': borra de la base los documentos que ya no están en rag/
	[switch]$Prune
)

$ErrorActionPreference = 'Stop'
Set-Location (Join-Path $PSScriptRoot '..')

$targets = [ordered]@{
	local = @{
		Label  = 'LOCAL · manuartedb_dev en Docker'
		Remote = $false
	}
	staging = @{
		Label      = 'STAGING · zephyr'
		Remote     = $true
		DbHost     = 'zephyr.proxy.rlwy.net'
		DbPort     = '17087'
		DbName     = 'postgres'
		DbUser     = 'postgres'
		# Palabra que hay que escribir para confirmar. Se usa el nombre del
		# servidor y no un "sí": obliga a leer contra qué se está ejecutando.
		Keyword    = 'zephyr'
	}
	production = @{
		Label   = 'PRODUCTION · kodama'
		Remote  = $true
		DbHost  = 'kodama.proxy.rlwy.net'
		DbPort  = '44732'
		DbName  = 'postgres'
		DbUser  = 'postgres'
		Keyword = 'kodama'
	}
}

# ── Menú, si no se pasó entorno ──────────────────────────────────────────────
if (-not $Environment) {
	Write-Host ''
	Write-Host '  Which database?' -ForegroundColor Cyan
	Write-Host ''
	$index = 0
	$options = @()
	foreach ($key in $targets.Keys) {
		$index++
		$options += $key
		$color = if ($key -eq 'production') { 'Red' } else { 'Gray' }
		Write-Host ("    {0}) {1}" -f $index, $targets[$key].Label) -ForegroundColor $color
	}
	Write-Host ''
	$choice = Read-Host "  1-$index"
	$parsed = 0
	if (-not [int]::TryParse($choice, [ref]$parsed) -or $parsed -lt 1 -or $parsed -gt $index) {
		Write-Host '  Invalid option.' -ForegroundColor Red
		exit 1
	}
	$Environment = $options[$parsed - 1]
}

$target = $targets[$Environment]
$exitCode = 1

# Deshacer una migración o sembrar datos en producción no es rutina: 43 de las
# 62 migraciones hacen removeColumn o dropTable en su `down`, así que un undo
# borra datos del cliente. Y la palabra de confirmación es la misma que la de
# un migrate normal, o sea que se teclea por costumbre. Se bloquea aquí: si
# alguna vez hace falta de verdad, se prepara a mano, con un dump reciente
# hecho y verificado antes.
if ($Environment -eq 'production' -and $Command -eq 'migrate:undo') {
	Write-Host ''
	Write-Host "  '$Command' is blocked against production." -ForegroundColor Red
	Write-Host '  43 of 62 migrations drop columns or tables on their down step.' -ForegroundColor Red
	Write-Host '  Do it by hand, with a fresh dump verified first.' -ForegroundColor Red
	Write-Host ''
	exit 1
}

# `seed:all` solo tiene sentido sobre una base vacía. config/config.js no define
# `seederStorage`, así que sequelize-cli usa 'none': los seeders NO se registran
# en ninguna tabla y `db:seed:all` vuelve a correr los 27 desde el primero. En
# una base ya sembrada eso revienta en el seeder de permisos, porque
# permission.name es UNIQUE, y deja a medias lo que hubiera corrido antes.
# Peor: `city` no tiene ninguna restricción única, así que un orden distinto
# duplicaría todas las ciudades en silencio. Contra un servidor se siembra de
# uno en uno, con `seed`.
if ($target.Remote -and $Command -eq 'seed:all') {
	Write-Host ''
	Write-Host "  'seed:all' is blocked against $Environment." -ForegroundColor Red
	Write-Host '  Seeders are not tracked (no seederStorage), so it re-runs all 27' -ForegroundColor Red
	Write-Host '  from the first one. Run a single seeder instead:' -ForegroundColor Red
	Write-Host "    npm run migrate:env -- $Environment seed <file.js>" -ForegroundColor Yellow
	Write-Host ''
	exit 1
}

if ($Command -eq 'seed') {
	if (-not $Seeder) {
		Write-Host ''
		Write-Host '  Which seeder? Pass the file name from seeders/:' -ForegroundColor Red
		Write-Host "    npm run migrate:env -- $Environment seed <file.js>" -ForegroundColor Yellow
		Write-Host ''
		exit 1
	}

	# Se comprueba antes de pedir la contraseña: un nombre mal escrito hace que
	# sequelize-cli termine en 0 sin insertar nada, y eso se lee como éxito.
	if (-not (Test-Path (Join-Path 'seeders' $Seeder))) {
		Write-Host ''
		Write-Host "  seeders/$Seeder does not exist." -ForegroundColor Red
		Write-Host ''
		exit 1
	}
}

if ($Prune -and $Command -ne 'rag:load') {
	Write-Host ''
	Write-Host '  -Prune only applies to rag:load.' -ForegroundColor Red
	Write-Host ''
	exit 1
}
# @(...) mantiene un arreglo: con un solo elemento, `if` lo devolvería como
# string y el splat lo pasaría a node letra por letra ("-", "-", "p", ...).
$ragFlags = @(if ($Prune) { '--prune' })

# Qué se va a ejecutar de verdad, ya resuelto, para imprimirlo y para correrlo
$runArgs = switch ($Command) {
	'status' { $null }
	'rag:load' { @('run', 'rag:load', '--', '--apply') + $ragFlags }
	'seed' { @('run', 'seed', '--', $Seeder) }
	default { @('run', $Command) }
}

Write-Host ''
Write-Host "  target  : $($target.Label)" -ForegroundColor Cyan
Write-Host "  command : $(if ($Command -eq 'status') { 'status only' } else { "npm $($runArgs -join ' ')" })" -ForegroundColor Cyan

# ── local: no se inyecta nada, dotenv lee .env tal cual ──────────────────────
if (-not $target.Remote) {
	Write-Host ''
	Write-Host '=== target check ===' -ForegroundColor Cyan
	node scripts/db-target.js
	if ($LASTEXITCODE -ne 0) { exit 1 }
	Write-Host ''
	if ($Command -eq 'status') { npx sequelize-cli db:migrate:status } else { npm @runArgs }
	exit $LASTEXITCODE
}

Write-Host "  server  : $($target.DbUser)@$($target.DbHost):$($target.DbPort)/$($target.DbName)" -ForegroundColor Cyan
Write-Host ''

$securePassword = Read-Host '  password' -AsSecureString
if ($securePassword.Length -eq 0) {
	Write-Host '  No password given, aborted.' -ForegroundColor Red
	exit 1
}
$password = ConvertFrom-SecureString $securePassword -AsPlainText
$securePassword.Dispose()

# Se guardan los valores previos para restaurarlos haya pasado lo que haya pasado.
$previous = @{}
foreach ($name in 'DB_HOST', 'DB_PORT', 'DB_NAME', 'DB_USER', 'DB_PASSWORD') {
	$previous[$name] = [Environment]::GetEnvironmentVariable($name)
}

try {
	$env:DB_HOST     = $target.DbHost
	$env:DB_PORT     = $target.DbPort
	$env:DB_NAME     = $target.DbName
	$env:DB_USER     = $target.DbUser
	$env:DB_PASSWORD = $password

	# Primero, contra qué servidor se está hablando de verdad. sequelize-cli
	# imprime "Using environment development" siempre, porque config/config.js
	# define las tres claves igual: esa línea no distingue local de Railway.
	Write-Host ''
	Write-Host '=== target check ===' -ForegroundColor Cyan
	node scripts/db-target.js
	$exitCode = $LASTEXITCODE

	# Después, qué migraciones se van a aplicar. Nada se ejecuta a ciegas.
	$nothingToLoad = $false
	if ($exitCode -eq 0) {
		Write-Host ''
		# Para rag:load, el equivalente es la simulación: qué documentos se van a
		# crear, cambiar o borrar, sin escribir nada.
		if ($Command -eq 'rag:load') {
			Write-Host '=== rag docs to load (dry run) ===' -ForegroundColor Cyan
			# Al capturar la salida, PowerShell la decodifica con la página de
			# códigos de la consola: sin UTF-8, "¿" sale como "┬┐".
			[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
			$preview = node scripts/load-rag-docs.js @ragFlags 2>&1
			$exitCode = $LASTEXITCODE
			$preview | ForEach-Object { Write-Host $_ }
			# Sin nada que cargar no se pide confirmación: teclear la palabra
			# para una acción vacía solo entrena a teclearla sin leer.
			$nothingToLoad = ($preview -join "`n") -match 'Nothing to load'
		}
		else {
			Write-Host '=== pending migrations ===' -ForegroundColor Cyan
			npx sequelize-cli db:migrate:status
			$exitCode = $LASTEXITCODE
		}
	}

	if ($exitCode -eq 0 -and $nothingToLoad) {
		Write-Host ''
		Write-Host 'Nothing was run.' -ForegroundColor Yellow
	}
	elseif ($exitCode -eq 0 -and $Command -ne 'status') {
		Write-Host ''
		$answer = Read-Host "Type '$($target.Keyword)' to run 'npm $($runArgs -join ' ')' against $($target.Label)"
		if ($answer -eq $target.Keyword) {
			Write-Host ''
			npm @runArgs
			$exitCode = $LASTEXITCODE
		}
		else {
			Write-Host 'Cancelled. Nothing was run.' -ForegroundColor Yellow
			$exitCode = 1
		}
	}
	elseif ($exitCode -ne 0) {
		Write-Host 'Target check or dry run failed. Nothing was run.' -ForegroundColor Red
	}
}
finally {
	foreach ($name in $previous.Keys) {
		[Environment]::SetEnvironmentVariable($name, $previous[$name])
	}
	$password = $null
}

exit $exitCode
