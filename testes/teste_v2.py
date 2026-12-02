"""Testes da versão 2 do Controle Financeiro com um Supabase FALSO.

Roda um servidor local da pasta do repositório, abre a página v2 no Chromium
(Playwright) trocando a biblioteca do Supabase pelo mock_supabase.js e confere,
de ponta a ponta, as funções principais: entrar, lançar, pagar, editar,
excluir, recorrência, metas, contas, orçamento, importação da versão antiga,
fila sem internet e tempo real entre duas abas (duas pessoas).

Uso:  python testes/teste_v2.py
Nada aqui fala com a internet nem com banco real.
"""
import http.server
import json
import os
import socketserver
import sys
import threading
import time
from datetime import date, datetime
from pathlib import Path

from playwright.sync_api import sync_playwright, expect

RAIZ = Path(__file__).resolve().parents[1]
PORTA = 8765
BASE = f"http://127.0.0.1:{PORTA}/v2/index.html"
MOCK_JS = (RAIZ / "testes" / "mock_supabase.js").read_text(encoding="utf-8")
CONFIG_JS = "window.GPLAN_CONFIG = { supabaseUrl: 'https://mock.supabase.co', supabaseKey: 'mock', nomeDaCasa: 'Casa Teste', vapidPublicKey: 'BTESTE' };"
CASA = "00000000-0000-0000-0000-000000000001"

falhas = []
erros_console = []


def servidor():
    class Quieto(http.server.SimpleHTTPRequestHandler):
        def log_message(self, *args):
            pass

    handler = lambda *a, **k: Quieto(*a, directory=str(RAIZ), **k)
    socketserver.TCPServer.allow_reuse_address = True
    httpd = socketserver.TCPServer(("127.0.0.1", PORTA), handler)
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    return httpd


def rotear(page):
    # Relógio fixo no ponto de partida (20/11/2026 10:00, correndo normal): os exemplos de
    # dezembro do teste não podem depender do dia em que o teste roda.
    page.clock.install(time=datetime(2026, 11, 20, 10, 0, 0))
    page.clock.resume()
    page.route("**/cdn.jsdelivr.net/**", lambda r: r.fulfill(status=200, content_type="application/javascript", body=MOCK_JS))
    page.route("**/cdn.tailwindcss.com/**", lambda r: r.fulfill(status=200, content_type="application/javascript", body="window.tailwind=window.tailwind||{};"))
    page.route("**/fonts.googleapis.com/**", lambda r: r.fulfill(status=200, content_type="text/css", body=""))
    page.route("**/config.js", lambda r: r.fulfill(status=200, content_type="application/javascript", body=CONFIG_JS))
    page.on("pageerror", lambda e: erros_console.append(f"pageerror: {e}"))
    page.on("console", lambda m: erros_console.append(f"console.{m.type}: {m.text}") if m.type == "error" and "Failed to load resource" not in m.text else None)


def txt(page, seletor):
    """Texto do elemento com o espaço especial do R$ trocado por espaço comum."""
    return (page.text_content(seletor) or "").replace(" ", " ")


def checar(cond, msg):
    if cond:
        print(f"  OK   {msg}")
    else:
        print(f"  FALHA {msg}")
        falhas.append(msg)


def db(page):
    return page.evaluate("JSON.parse(localStorage.getItem('mock-db') || 'null')")


def entrar(page, email, senha="123456"):
    page.goto(BASE)
    page.wait_for_selector("#auth-shell:not(.hidden)", timeout=10000)
    page.fill("#auth-email", email)
    page.fill("#auth-password", senha)
    page.click("#auth-submit-btn")
    page.wait_for_selector("#app:not(.hidden)", timeout=10000)
    page.wait_for_function("document.getElementById('live-indicator').classList.contains('ok')", timeout=10000)


def abrir_modal_tx(page):
    page.click("#fab")
    page.wait_for_selector("#modal-tx.active")


def lancar(page, valor, descricao, tipo="expense", status="pending", categoria=None, recorrente=False, vencimento=None, pagamento=None):
    abrir_modal_tx(page)
    page.click("#btn-expense" if tipo == "expense" else "#btn-income")
    page.fill("#tx-amount", "")
    page.type("#tx-amount", valor)
    page.fill("#tx-desc", descricao)
    page.select_option("#tx-category", categoria or ("food" if tipo == "expense" else "salary"))
    if vencimento:
        page.fill("#tx-date", vencimento)
    if pagamento:
        page.fill("#tx-pay-date", pagamento)
    page.click("#btn-status-pending" if status == "pending" else "#btn-status-paid")
    if recorrente:
        page.click("#recurring-toggle")
    page.click("#form-tx button[type=submit]")
    try:
        page.wait_for_function("!document.getElementById('modal-tx').classList.contains('active')", timeout=8000)
    except Exception:
        diag = page.evaluate("""() => ({
            amount: document.getElementById('tx-amount').value,
            desc: document.getElementById('tx-desc').value,
            cat: document.getElementById('tx-category').value,
            conta: document.getElementById('tx-account').value,
            toasts: [...document.querySelectorAll('.toast')].map(t => t.textContent),
            txs: State.transactions.length,
            fila: queue.length,
            ativo: document.activeElement && document.activeElement.id
        })""")
        print("  DIAGNOSTICO lancar:", json.dumps(diag, ensure_ascii=False))
        page.screenshot(path=str(RAIZ / "testes" / "falha_lancar.png"))
        raise


FAKE_SW = """
(() => {
  window.__fakeSub = null;
  window.__notifs = [];
  const fakeReg = {
    pushManager: {
      async getSubscription() { return window.__fakeSub; },
      async subscribe() {
        window.__fakeSub = {
          endpoint: 'https://push.exemplo/abc',
          toJSON() { return { endpoint: this.endpoint, keys: { p256dh: 'P', auth: 'A' } }; },
          async unsubscribe() { window.__fakeSub = null; return true; }
        };
        return window.__fakeSub;
      }
    },
    async showNotification(t, o) { window.__notifs.push({ t, o }); },
    async update() {}
  };
  // O Chromium sem janela diz 'denied' até alguém chamar requestPermission; simulamos o navegador normal.
  window.__perm = 'default';
  Object.defineProperty(Notification, 'permission', { get: () => window.__perm, configurable: true });
  Notification.requestPermission = async () => { window.__perm = 'granted'; return 'granted'; };
  if (!navigator.serviceWorker) Object.defineProperty(navigator, 'serviceWorker', { value: {}, configurable: true });
  navigator.serviceWorker.getRegistration = async () => fakeReg;
})();
"""


def esperar_fila_vazia(page):
    page.wait_for_function("document.getElementById('settings-queue-count').textContent === '0'", timeout=10000)


def main():
    httpd = servidor()
    hoje = "2026-11-20"  # mesmo dia do relógio fixo do navegador (rotear)
    with sync_playwright() as p:
        browser = p.chromium.launch()
        ctx = browser.new_context(viewport={"width": 420, "height": 860}, locale="pt-BR", timezone_id="America/Recife", service_workers="block")
        page = ctx.new_page()
        rotear(page)

        print("\n== 1. Entrar e carregar a casa")
        page.goto(BASE)
        page.evaluate("localStorage.clear(); sessionStorage.clear();")
        entrar(page, "daniel@teste.com")
        checar(page.evaluate("State.members.length") == 3 and page.evaluate("document.getElementById('live-indicator').classList.contains('ok')"), "tempo real ligado e 3 membros carregados")
        checar(txt(page, "#sidebar-casa-name").strip() == "Casa Teste", "nome da casa na barra lateral")
        page.click("#bottom-nav .nav-item[data-page='dashboard']")

        print("\n== 2. Data do novo lançamento é a data LOCAL de hoje")
        abrir_modal_tx(page)
        checar(page.input_value("#tx-date") == hoje, f"campo data = {hoje}")
        page.click("#modal-tx .modal-title-row button")
        page.wait_for_function("!document.getElementById('modal-tx').classList.contains('active')")

        print("\n== 3. Lançar despesa pendente e conferir tela + banco")
        lancar(page, "18640", "Mercado")
        esperar_fila_vazia(page)
        d = db(page)
        rows = [r for r in d["lancamentos"] if r["description"] == "Mercado"]
        checar(len(rows) == 1, "uma linha 'Mercado' no banco")
        r = rows[0]
        checar(abs(r["amount"] - 186.40) < 0.001 and r["casa_id"] == CASA and r["created_by"] == "u1" and r["status"] == "pending" and r["date"] == hoje, "linha com valor, casa, autor, status e data certos")
        checar("R$ 186,40" in txt(page, "#dash-expense"), "painel mostra despesa R$ 186,40")
        checar("1 conta vencendo" in txt(page, "#due-alerts-title"), "aviso de conta vencendo hoje")

        print("\n== 4. Marcar como pago pelo Controle")
        page.click("#bottom-nav .nav-item[data-page='control']")
        page.click("[data-control-tab='expense']")
        page.click("#control-expense-list .toggle-status-btn")
        esperar_fila_vazia(page)
        d = db(page)
        checar(d["lancamentos"][0]["status"] == "paid", "status virou 'paid' no banco")
        checar("Pago" in txt(page, "#control-expense-list .toggle-status-btn"), "botão mostra 'Pago'")

        print("\n== 5. Editar valor e descrição")
        page.click("#control-expense-list .tx-item")
        page.wait_for_selector("#modal-tx.active")
        page.fill("#tx-amount", "")
        page.type("#tx-amount", "20000")
        page.fill("#tx-desc", "Mercado do mês")
        page.click("#form-tx button[type=submit]")
        esperar_fila_vazia(page)
        d = db(page)
        checar(len(d["lancamentos"]) == 1 and abs(d["lancamentos"][0]["amount"] - 200.0) < 0.001 and d["lancamentos"][0]["description"] == "Mercado do mês", "edição gravou sem duplicar")

        print("\n== 6. Receita recebida e saldo")
        lancar(page, "500000", "Salário", tipo="income", status="paid")
        esperar_fila_vazia(page)
        page.click("#bottom-nav .nav-item[data-page='dashboard']")
        checar("R$ 5.000,00" in txt(page, "#dash-income"), "painel mostra receita R$ 5.000,00")
        checar("R$ 4.800,00" in txt(page, "#dash-balance"), "saldo do período R$ 4.800,00")
        checar("4.800,00" in txt(page, "#conta-mes-dashboard"), "conta do mês: dinheiro hoje (pagos e recebidos) R$ 4.800,00")

        print("\n== 7. Recorrência: 12 linhas, depois excluir toda a série")
        lancar(page, "12000", "Internet", recorrente=True)
        esperar_fila_vazia(page)
        d = db(page)
        serie = [r for r in d["lancamentos"] if r["description"] == "Internet"]
        checar(len(serie) == 12, f"12 lançamentos recorrentes criados ({len(serie)})")
        checar(len({r["recurring_id"] for r in serie}) == 1 and all(r["recurring"] for r in serie), "todos com o mesmo código de recorrência")
        meses = sorted(r["date"][:7] for r in serie)
        checar(len(set(meses)) == 12, "um por mês, em 12 meses diferentes")
        page.click("#bottom-nav .nav-item[data-page='transactions']")
        page.wait_for_selector("#tx-list .tx-item")
        page.click("#tx-list .tx-item:has-text('Internet') button")
        page.wait_for_selector("#modal-tx.active")
        page.click("#delete-tx-btn")
        page.wait_for_selector("#modal-delete-recurring.active")
        page.click("#modal-delete-recurring .delete-option-btn.all")
        esperar_fila_vazia(page)
        d = db(page)
        checar(not [r for r in d["lancamentos"] if r["description"] == "Internet"], "série excluída do banco")
        checar(len(d["lancamentos"]) == 2, "sobraram os 2 lançamentos normais")

        print("\n== 8. Excluir um lançamento simples")
        page.click("#tx-list .tx-item:has-text('Salário') button")
        page.wait_for_selector("#modal-tx.active")
        page.click("#delete-tx-btn")
        esperar_fila_vazia(page)
        d = db(page)
        checar(len(d["lancamentos"]) == 1 and d["lancamentos"][0]["description"] == "Mercado do mês", "só 'Mercado do mês' restou")

        print("\n== 9. Metas: criar, aportar, arquivar, excluir com confirmação")
        page.click("#sidebar-overlay", force=True) if page.is_visible("#sidebar.active") else None
        page.evaluate("openPage('goals')")
        page.click("#page-goals .page-header button.bg-brand\\/15")
        page.wait_for_selector("#modal-goal.active")
        page.fill("#goal-title", "Viagem")
        page.type("#goal-target", "300000")
        page.type("#goal-current", "50000")
        page.click("#modal-goal button[type=submit]")
        esperar_fila_vazia(page)
        d = db(page)
        checar(len(d["metas"]) == 1 and abs(d["metas"][0]["target"] - 3000) < 0.001 and abs(d["metas"][0]["current"] - 500) < 0.001, "meta gravada com 3.000 / 500")
        page.click("#goals-list .goal-add-btn")
        page.wait_for_selector("#modal-goal-add.active")
        page.type("#goal-add-amount", "25000")
        page.click("#modal-goal-add button[type=submit]")
        esperar_fila_vazia(page)
        d = db(page)
        checar(abs(d["metas"][0]["current"] - 750) < 0.001 and len(d["metas"][0]["contributions"]) == 1 and d["metas"][0]["contributions"][0]["by"] == "u1", "aporte de 250 registrado com autor")
        page.click("#goals-list .goal-icon-btn.warn")
        esperar_fila_vazia(page)
        checar(db(page)["metas"][0]["archived"] is True, "meta arquivada")
        page.click("[data-goal-tab='archived']")
        page.click("#goals-list .goal-icon-btn.danger")
        page.wait_for_selector("#modal-confirm.active")
        page.click("#confirm-ok")
        esperar_fila_vazia(page)
        checar(len(db(page)["metas"]) == 0, "meta excluída após confirmação")

        print("\n== 10. Contas e orçamento")
        page.evaluate("openPage('settings')")
        page.click("[data-settings-tab='accounts']")
        page.click("[data-settings-panel='accounts'] .settings-action-btn")
        page.wait_for_selector("#modal-account.active")
        page.fill("#account-name", "Nubank")
        page.select_option("#account-type", "Cartão de crédito")
        page.click("#account-color-swatches .swatch:nth-child(3)")
        page.click("#modal-account button[type=submit]")
        esperar_fila_vazia(page)
        d = db(page)
        nb = [c for c in d["contas"] if c["name"] == "Nubank"]
        checar(len(nb) == 1 and nb[0]["color"] == "#9c7cfa" and nb[0]["type"] == "Cartão de crédito", "conta Nubank gravada com cor e tipo")
        page.fill("#settings-budgets-list .budget-row:nth-child(3) input", "")
        page.type("#settings-budgets-list .budget-row:nth-child(3) input", "80000")
        page.press("#settings-budgets-list .budget-row:nth-child(3) input", "Tab")
        esperar_fila_vazia(page)
        d = db(page)
        orc = [o for o in d["orcamentos"] if o["category"] == "food"]
        checar(len(orc) == 1 and abs(orc[0]["amount"] - 800) < 0.001, "orçamento de Alimentação = 800 no banco")

        print("\n== 11. Perfil: nome e cor")
        page.click("[data-settings-tab='profile']")
        page.fill("#settings-name", "Daniel B.")
        page.click("#settings-color-swatches .swatch:nth-child(5)")
        page.click("[data-settings-panel='profile'].bg-brand")
        esperar_fila_vazia(page)
        d = db(page)
        m = [x for x in d["membros"] if x["user_id"] == "u1"][0]
        checar(m["nome"] == "Daniel B." and m["cor"] == "#00c853", "perfil gravado em membros")

        print("\n== 12. Sem internet: fila guarda e envia quando volta")
        page.evaluate("Object.defineProperty(navigator, 'onLine', { configurable: true, get: () => false }); window.dispatchEvent(new Event('offline'));")
        lancar(page, "4500", "Padaria", status="paid")
        time.sleep(0.5)
        checar(txt(page, "#settings-queue-count").strip() == "1", "1 alteração esperando internet")
        checar(not [r for r in db(page)["lancamentos"] if r["description"] == "Padaria"], "banco ainda não tem 'Padaria'")
        checar("Padaria" in txt(page, "#dash-tx-list") or page.evaluate("State.transactions.some(t => t.description === 'Padaria')"), "tela já mostra 'Padaria'")
        page.evaluate("Object.defineProperty(navigator, 'onLine', { configurable: true, get: () => true }); window.dispatchEvent(new Event('online'));")
        esperar_fila_vazia(page)
        checar(len([r for r in db(page)["lancamentos"] if r["description"] == "Padaria"]) == 1, "'Padaria' chegou ao banco quando a internet voltou")

        print("\n== 13. Tempo real entre duas pessoas (segunda aba = Maria)")
        page2 = ctx.new_page()
        rotear(page2)
        entrar(page2, "maria@teste.com")
        page.bring_to_front()
        page.evaluate("openPage('dashboard')")
        page.evaluate("document.querySelectorAll('.toast').forEach(t => t.remove())")
        lancar(page2, "9990", "Luz", status="pending")
        page.wait_for_function("State.transactions.some(t => t.description === 'Luz')", timeout=10000)
        tx_luz = page.evaluate("State.transactions.find(t => t.description === 'Luz')")
        checar(tx_luz["updatedBy"] == "u2", "lançamento da Maria chegou na aba do Daniel com autor u2")
        page.wait_for_selector(".toast:has-text('Maria lançou uma despesa')", timeout=10000)
        checar(True, "aviso 'Maria lançou uma despesa' apareceu")
        page.evaluate("openPage('transactions')")
        checar("Maria" in txt(page, "#tx-list .tx-item:has-text('Luz') .tx-sub"), "lista mostra '· Maria' no lançamento")
        page2.click("#bottom-nav .nav-item[data-page='control']")
        page2.click("[data-control-tab='expense']")
        page2.click("#control-expense-list .tx-item:has-text('Luz') .toggle-status-btn")
        page.wait_for_function("State.transactions.find(t => t.description === 'Luz')?.status === 'paid'", timeout=10000)
        checar(True, "pagamento feito pela Maria refletiu na aba do Daniel")
        page.wait_for_selector(".toast:has-text('Maria pagou')", timeout=10000)
        checar(True, "aviso 'Maria marcou como pago' apareceu")
        page2.evaluate("openPage('transactions')")
        page2.wait_for_function("State.transactions.some(t => t.description === 'Padaria')", timeout=10000)
        checar(True, "aba da Maria também tem os lançamentos do Daniel")
        page2.close()

        print("\n== 14. Importar dados da versão antiga guardados no aparelho")
        page3 = ctx.new_page()
        rotear(page3)
        page3.goto(BASE)
        page3.evaluate("localStorage.clear(); sessionStorage.clear();")
        legado = {
            "profile": {"name": "Daniel", "email": "daniel@teste.com"},
            "accounts": [{"id": "checking", "name": "Conta Principal", "type": "Conta corrente", "color": "#00b4a0"}, {"id": "9999_itau", "name": "Itaú", "type": "Conta corrente", "color": "#ff8a50"}],
            "budgets": {"home": 1500, "food": 0},
            "goals": [{"id": "g1", "title": "Reserva", "category": "emergency", "deadline": "2027-06", "target": 10000, "current": 2500, "contributions": []}],
            "transactions": [
                {"id": "1700000000001", "type": "expense", "amount": 1200, "description": "Aluguel", "date": f"{hoje[:7]}-05", "category": "home", "accountId": "checking", "paymentMethod": "pix", "status": "paid", "recurring": False},
                {"id": "1700000000002", "type": "income", "amount": 3500, "description": "Salário antigo", "date": f"{hoje[:7]}-01", "category": "salary", "accountId": "9999_itau", "paymentMethod": "pix", "status": "paid", "recurring": False},
                {"id": "1700000000003", "type": "expense", "amount": 99.9, "description": "Farmácia", "date": f"{hoje[:7]}-10", "category": "health", "accountId": "conta_que_nao_existe", "paymentMethod": "debit", "status": "pending", "recurring": False},
            ],
        }
        page3.evaluate("(l) => localStorage.setItem('golbuy_v7:daniel@teste.com', JSON.stringify(l))", legado)
        entrar(page3, "daniel@teste.com")
        page3.wait_for_selector("#modal-confirm.active", timeout=10000)
        checar("3 lançamentos e 1 metas" in txt(page3, "#confirm-message"), "pergunta de importação com 3 lançamentos e 1 meta")
        page3.click("#confirm-ok")
        esperar_fila_vazia(page3)
        d = db(page3)
        checar(len(d["lancamentos"]) == 3 and len(d["metas"]) == 1, "3 lançamentos e 1 meta importados")
        checar(any(c["id"] == "9999_itau" for c in d["contas"]), "conta Itaú criada na importação")
        farm = [r for r in d["lancamentos"] if r["description"] == "Farmácia"][0]
        checar(farm["account_id"] == "checking", "conta inexistente caiu na conta principal")
        checar(any(o["category"] == "home" and abs(o["amount"] - 1500) < 0.001 for o in d["orcamentos"]), "orçamento de Moradia importado")
        checar("R$ 1.299,90" in txt(page3, "#dash-expense"), "painel do mês mostra as despesas importadas")
        page3.close()

        print("\n== 14b. Importar da nuvem antiga (tabela user_states do mesmo projeto)")
        page5 = ctx.new_page()
        rotear(page5)
        page5.goto(BASE)
        page5.evaluate("localStorage.clear(); sessionStorage.clear();")
        nuvem_antiga = {
            "profile": {"name": "Daniel", "email": "daniel@teste.com"},
            "accounts": [{"id": "checking", "name": "Conta Principal", "type": "Conta corrente", "color": "#00b4a0"}],
            "budgets": {},
            "goals": [],
            "transactions": [
                {"id": "1600000000001", "type": "expense", "amount": 350, "description": "Condomínio", "date": f"{hoje[:7]}-03", "category": "home", "accountId": "checking", "paymentMethod": "pix", "status": "paid", "recurring": False},
                {"id": "1600000000002", "type": "income", "amount": 1000, "description": "Freela", "date": f"{hoje[:7]}-04", "category": "freelance", "accountId": "checking", "paymentMethod": "pix", "status": "pending", "recurring": False},
            ],
        }
        page5.evaluate("""(l) => { const db = window.__mockSeed(); db.user_states = [{ user_id: 'u1', app_state: l, updated_at: new Date().toISOString() }]; localStorage.setItem('mock-db', JSON.stringify(db)); }""", nuvem_antiga)
        entrar(page5, "daniel@teste.com")
        page5.wait_for_selector("#modal-confirm.active", timeout=10000)
        checar("na nuvem antiga" in txt(page5, "#confirm-message") and "2 lançamentos" in txt(page5, "#confirm-message"), "pergunta cita a nuvem antiga com 2 lançamentos")
        page5.click("#confirm-ok")
        esperar_fila_vazia(page5)
        d = db(page5)
        checar(len(d["lancamentos"]) == 2 and {r["description"] for r in d["lancamentos"]} == {"Condomínio", "Freela"}, "2 lançamentos vieram da nuvem antiga para a casa")
        page5.close()

        print("\n== 15. Recuperação de senha e troca")
        page4 = ctx.new_page()
        rotear(page4)
        page4.goto(BASE)
        page4.evaluate("sessionStorage.clear();")
        page4.reload()
        page4.wait_for_selector("#auth-shell:not(.hidden)")
        page4.fill("#auth-email", "daniel@teste.com")
        page4.click("#auth-forgot-btn")
        page4.wait_for_function("document.getElementById('auth-status').textContent.includes('Enviei um link')")
        reset = page4.evaluate("window.__mockResetFor")
        checar(reset["email"] == "daniel@teste.com" and reset["opts"]["redirectTo"].endswith("/v2/index.html"), "pedido de recuperação com link de volta para o app")
        entrar(page4, "daniel@teste.com")
        page4.evaluate("window.__mockFireRecovery()")
        page4.wait_for_selector("#modal-password-change.active")
        page4.fill("#force-new-password", "novasenha1")
        page4.fill("#force-confirm-password", "novasenha1")
        page4.click("#force-password-submit")
        page4.wait_for_function("!document.getElementById('modal-password-change').classList.contains('active')")
        checar(page4.evaluate("window.__mockLastPassword") == "novasenha1", "nova senha enviada ao banco")
        page4.close()

        print("\n== 15b. Administrador: nome da casa, renomear, convidar, atividade")
        page.evaluate("openPage('settings')")
        page.click("[data-settings-tab='casa']")
        page.wait_for_timeout(300)
        checar(page.is_visible("#casa-convites-card") and page.is_visible("#casa-perigo-card") and page.is_visible("#casa-nome-form"), "administrador vê convites, nome da casa e zona de perigo")
        checar("administrador" in txt(page, "#casa-members"), "lista marca quem é administrador")
        page.fill("#casa-nome-input", "Casa Nova")
        page.click("#casa-nome-form button")
        esperar_fila_vazia(page)
        checar(db(page)["casas"][0]["nome"] == "Casa Nova" and txt(page, "#sidebar-casa-name").strip() == "Casa Nova", "nome da casa gravado e refletido na barra")
        page.click("#casa-members .member-item:nth-child(2) .member-btn:not(.danger)")
        page.wait_for_selector("#modal-prompt.active")
        page.fill("#prompt-input", "Maria Silva")
        page.click("#prompt-ok")
        esperar_fila_vazia(page)
        checar([x for x in db(page)["membros"] if x["user_id"] == "u2"][0]["nome"] == "Maria Silva", "Maria renomeada pelo administrador")
        page.fill("#convite-email", "joao@teste.com")
        page.click("#casa-convites-card .admin-secondary-btn")
        esperar_fila_vazia(page)
        checar(any(c["email"] == "joao@teste.com" for c in db(page)["convites"]), "convite gravado no banco")
        checar("joao@teste.com" in txt(page, "#casa-convites"), "convite aparece como pendente")
        page.click("#historico-atualizar")
        page.wait_for_selector("#casa-historico .admin-audit-item", timeout=10000)
        checar("lançou" in txt(page, "#casa-historico"), "atividade recente lista quem lançou")

        print("\n== 15c. Membro comum não vê controles de administrador")
        page2 = ctx.new_page()
        rotear(page2)
        entrar(page2, "maria@teste.com")
        page2.evaluate("openPage('settings')")
        page2.click("[data-settings-tab='casa']")
        page2.wait_for_timeout(300)
        checar(not page2.is_visible("#casa-convites-card") and not page2.is_visible("#casa-perigo-card") and not page2.is_visible("#casa-nome-form"), "Maria não vê convites, nome da casa nem zona de perigo")
        checar(page2.evaluate("State.profile.name") == "Maria Silva", "Maria já vê o nome novo")
        page2.close()

        print("\n== 15d. Criar conta com convite (e recusa sem convite)")
        page6 = ctx.new_page()
        rotear(page6)
        page6.goto(BASE)
        page6.evaluate("sessionStorage.clear()")
        page6.reload()
        page6.wait_for_selector("#auth-shell:not(.hidden)")
        page6.click("#auth-signup-toggle")
        page6.fill("#signup-name", "Intruso")
        page6.fill("#signup-email", "intruso@teste.com")
        page6.fill("#signup-password", "123456")
        page6.fill("#signup-confirm", "123456")
        page6.click("#signup-submit-btn")
        page6.wait_for_function("document.getElementById('auth-status').textContent.includes('não foi convidado')", timeout=10000)
        checar(True, "sem convite, o cadastro é recusado com mensagem clara")
        page6.fill("#signup-name", "João")
        page6.fill("#signup-email", "joao@teste.com")
        page6.click("#signup-submit-btn")
        page6.wait_for_selector("#app:not(.hidden)", timeout=10000)
        page6.wait_for_function("document.getElementById('live-indicator').classList.contains('ok')", timeout=10000)
        checar(page6.evaluate("State.members.length") == 4 and page6.evaluate("State.profile.name") == "João", "João entrou na casa pelo convite com o nome escolhido")
        checar(not page6.is_visible("#casa-convites-card"), "João não é administrador")
        page6.close()
        page.click("#historico-atualizar")
        page.wait_for_timeout(500)
        checar("joao@teste.com" not in txt(page, "#casa-convites"), "convite usado some da lista do administrador")

        print("\n== 15e. Pergunta do nome quando o nome ainda é o pedaço do e-mail")
        page8 = ctx.new_page()
        rotear(page8)
        entrar(page8, "ana@teste.com")
        page8.wait_for_selector("#modal-prompt.active", timeout=10000)
        checar("Como você quer aparecer" in txt(page8, "#prompt-title"), "app pergunta o nome da Ana")
        page8.fill("#prompt-input", "Ana Paula")
        page8.click("#prompt-ok")
        esperar_fila_vazia(page8)
        checar([x for x in db(page8)["membros"] if x["user_id"] == "u3"][0]["nome"] == "Ana Paula", "nome da Ana gravado")
        page8.close()

        print("\n== 15f. Apagar todos os dados da casa (só com a palavra APAGAR)")
        page.bring_to_front()
        page.click("#apagar-tudo-btn")
        page.wait_for_selector("#modal-prompt.active")
        page.fill("#prompt-input", "nao")
        page.click("#prompt-ok")
        page.wait_for_timeout(300)
        checar(len(db(page)["lancamentos"]) > 0, "palavra errada não apaga nada")
        page.click("#apagar-tudo-btn")
        page.wait_for_selector("#modal-prompt.active")
        page.fill("#prompt-input", "APAGAR")
        page.click("#prompt-ok")
        page.wait_for_function("State.transactions.length === 0", timeout=10000)
        d = db(page)
        checar(len(d["lancamentos"]) == 0 and len(d["metas"]) == 0 and len(d["orcamentos"]) == 0, "lançamentos, metas e orçamentos apagados")
        checar(len(d["contas"]) >= 3 and len(d["membros"]) >= 4, "contas e pessoas continuam")
        try:
            page.wait_for_function("document.getElementById('casa-historico').textContent.includes('apagou todos os dados')", timeout=5000)
        except Exception:
            pass
        checar("apagou todos os dados" in txt(page, "#casa-historico"), "atividade registra o apagamento")

        print("\n== 17. Vencimento e data de pagamento em meses diferentes")
        page.evaluate("openPage('dashboard')")
        abrir_modal_tx(page)
        checar(page.input_value("#tx-pay-date") == page.input_value("#tx-date"), "pagamento começa igual ao vencimento")
        page.fill("#tx-date", "2026-11-20")
        checar(page.input_value("#tx-pay-date") == "2026-11-20", "pagamento acompanha o vencimento enquanto não é mexido")
        page.click("#tx-pay-next")
        checar(page.input_value("#tx-pay-date") == "2026-12-20", "botão 'mês seguinte' joga o pagamento um mês à frente")
        page.fill("#tx-pay-date", "2026-12-05")
        page.fill("#tx-date", "2026-11-21")
        checar(page.input_value("#tx-pay-date") == "2026-12-05", "depois de mexido, o pagamento não acompanha mais")
        dica = txt(page, "#tx-pay-hint")
        checar("novembro" in dica and "dezembro" in dica, f"aviso explica em que mês conta ({dica})")
        page.fill("#tx-amount", "")
        page.type("#tx-amount", "30000")
        page.fill("#tx-desc", "Cartão de crédito")
        page.select_option("#tx-category", "credit_card")
        page.click("#form-tx button[type=submit]")
        page.wait_for_function("!document.getElementById('modal-tx').classList.contains('active')")
        esperar_fila_vazia(page)
        row = [r for r in db(page)["lancamentos"] if r["description"] == "Cartão de crédito"][0]
        checar(row["date"] == "2026-11-21" and row["data_pagamento"] == "2026-12-05", "banco guarda vencimento e pagamento")
        page.evaluate("openPage('transactions'); updateTxFromInput('2026-11')")
        page.wait_for_timeout(200)
        checar("Cartão de crédito" not in txt(page, "#tx-list"), "não aparece no mês do vencimento")
        page.evaluate("updateTxFromInput('2026-12')")
        page.wait_for_timeout(200)
        lista = txt(page, "#tx-list")
        checar("Cartão de crédito" in lista and "vence" in lista and "nov" in lista.lower(), "aparece no mês do pagamento, com o vencimento ao lado")
        page.evaluate(f"editTransaction('{row['id']}')")
        page.wait_for_selector("#modal-tx.active")
        checar(page.input_value("#tx-date") == "2026-11-21" and page.input_value("#tx-pay-date") == "2026-12-05", "edição mostra as duas datas")
        page.click("#form-tx button[type=submit]")
        page.wait_for_function("!document.getElementById('modal-tx').classList.contains('active')")
        esperar_fila_vazia(page)
        row = [r for r in db(page)["lancamentos"] if r["description"] == "Cartão de crédito"][0]
        checar(row["data_pagamento"] == "2026-12-05", "salvar sem mexer mantém a data de pagamento")
        page.evaluate("openPage('calendar'); calDate = new Date(2026, 11, 1); State.calendarSelectedDate = null; renderCalendar();")
        page.click("button[onclick=\"selectCalendarDay('2026-12-05')\"]")
        page.wait_for_timeout(200)
        checar("Cartão de crédito" in txt(page, "#cal-day-list"), "calendário mostra no dia do pagamento")
        lancar(page, "9900", "Internet", categoria="home", recorrente=True, vencimento="2026-11-20", pagamento="2026-12-05")
        esperar_fila_vazia(page)
        serie = sorted([r for r in db(page)["lancamentos"] if r["description"] == "Internet"], key=lambda r: r["date"])
        checar(len(serie) >= 2 and serie[1]["date"] == "2026-12-20" and serie[1]["data_pagamento"] == "2027-01-05", "recorrência desloca as duas datas")
        lancar(page, "5000", "Padaria", vencimento="2026-12-03", pagamento="2026-12-03")
        esperar_fila_vazia(page)
        row = [r for r in db(page)["lancamentos"] if r["description"] == "Padaria"][0]
        checar(row["data_pagamento"] is None, "mesmo dia guarda pagamento vazio (segue o vencimento)")
        lancar(page, "250000", "Salário", tipo="income", status="paid", vencimento="2026-12-05")
        esperar_fila_vazia(page)
        page.evaluate("openPage('transactions'); updateTxFromInput('2026-12')")
        page.wait_for_timeout(200)
        checar(int(txt(page, "#tx-income-tab-count")) == 1 and int(txt(page, "#tx-expense-tab-count")) >= 3, "receita e despesas do mesmo mês de pagamento juntas")

        print("\n== 17b. Banco ainda sem a coluna data_pagamento")
        page.evaluate("sessionStorage.setItem('mock-sem-colunas', JSON.stringify({ lancamentos: ['data_pagamento'] }))")
        page.reload()
        page.wait_for_function("document.getElementById('live-indicator').classList.contains('ok')", timeout=10000)
        page.wait_for_function("payDateChecked === true", timeout=10000)
        checar(page.evaluate("payDateSupported") is False, "app percebe que a coluna não existe")
        abrir_modal_tx(page)
        checar((not page.is_visible("#tx-pay-wrap")) and page.is_visible("#tx-pay-unsupported"), "campo de pagamento escondido e aviso para rodar o SQL")
        page.evaluate("closeModalTx()")
        lancar(page, "1500", "Pão")
        esperar_fila_vazia(page)
        checar(any(r["description"] == "Pão" for r in db(page)["lancamentos"]), "lançamento salva mesmo sem a coluna")
        page.evaluate("sessionStorage.removeItem('mock-sem-colunas')")
        page.reload()
        page.wait_for_function("document.getElementById('live-indicator').classList.contains('ok')", timeout=10000)
        page.wait_for_function("payDateChecked === true", timeout=10000)
        checar(page.evaluate("payDateSupported") is True, "com a coluna de volta, o campo volta")

        print("\n== 18. Relatório: fluxo por data (mesma soma do Resumo)")
        page.evaluate("fluxoCarry = false; localStorage.setItem('gplan2:fluxo_carry', '0'); openPage('reports'); updateReportFromInput('2026-12'); switchReportTab('fluxo')")
        page.wait_for_timeout(300)
        linhas = page.evaluate("[...document.querySelectorAll('#report-fluxo .fluxo-row')].map(r => r.dataset.fluxoDate)")
        checar(linhas == ["2026-12-03", "2026-12-05"], f"só as datas do mês, sem linha 'Antes' nem itens do mês seguinte ({linhas})")
        l03 = txt(page, "[data-fluxo-date='2026-12-03']")
        checar("50,00" in l03 and "falta" in l03, "dia 03: saída sem receita fica como falta para a próxima data")
        l05 = txt(page, "[data-fluxo-date='2026-12-05']")
        checar("2.500,00" in l05 and "399,00" in l05 and "acumulado R$ 50,00" in l05 and "2.051,00" in l05, "dia 05: vencidos em novembro pagos no dia 05 entram aqui, com o acumulado do dia 03; saldo 2.051")
        checar("2.051,00" in txt(page, "#report-fluxo .fluxo-total") and "2.051,00" in txt(page, "#report-balance"), "fim do mês igual ao saldo do Resumo")
        page.click("[data-fluxo-date='2026-12-05'] .fluxo-head")
        page.wait_for_timeout(200)
        itens = txt(page, "[data-fluxo-date='2026-12-05'] .fluxo-items")
        checar("Salário" in itens and "vence 21/11" in itens, "tocar na data abre os lançamentos, com o vencimento de quem venceu antes")
        page.click("#fluxo-carry-btn")
        page.wait_for_timeout(200)
        abertura = page.evaluate("round2(State.transactions.filter(t => effectiveDate(t) && effectiveDate(t).slice(0, 7) < '2026-12').reduce((s, t) => s + (t.type === 'income' ? t.amount : -t.amount), 0))")
        esperado = f"{abs(abertura + 2051):,.2f}".replace(",", "X").replace(".", ",").replace("X", ".")
        checar(page.is_visible("#report-fluxo .fluxo-opening") and esperado in txt(page, "#report-fluxo .fluxo-total"), f"trazer saldo dos meses anteriores soma a abertura ({abertura}) ao mês")
        page.click("#fluxo-carry-btn")

        print("\n== 19. Avisos: tela de abertura, aviso com título, aparelho e segundo plano")
        checar(page.evaluate("!document.getElementById('splash') || document.getElementById('splash').classList.contains('off')"), "tela de abertura some quando o app carrega")
        page.evaluate("document.querySelectorAll('.toast').forEach(t => t.remove()); showToast('Mercado · R$ 120,00 · 05/12', 'info', 3000, { title: 'Maria lançou uma despesa' })")
        checar(page.evaluate("document.querySelector('.toast .toast-text strong')?.textContent") == "Maria lançou uma despesa" and "Mercado" in (page.evaluate("document.querySelector('.toast .toast-text span')?.textContent") or ""), "aviso na tela tem título e detalhe em linhas separadas")
        ctx.grant_permissions(["notifications"], origin=BASE.split("/v2/")[0])
        page.evaluate(FAKE_SW)
        page.evaluate("renderNotifSettings()")
        page.evaluate("openPage('settings')")
        page.click("[data-settings-tab='avisos']")
        page.click("#notif-enable-btn")
        page.wait_for_function("pushSubscriptionActive === true", timeout=10000)
        esperar_fila_vazia(page)
        assin = db(page).get("push_assinaturas", [])
        checar(len(assin) == 1 and assin[0]["user_id"] == "u1" and assin[0]["endpoint"] == "https://push.exemplo/abc" and assin[0]["p256dh"] == "P", "cadastro do aparelho gravado no banco")
        checar("ligado" in txt(page, "#notif-bg-status"), "tela mostra 'com o app fechado: ligado'")
        page.click("#notif-test-btn")
        page.wait_for_timeout(600)
        checar(page.evaluate("(window.__notifs || []).length") >= 1, "aviso de teste mostrado pelo próprio aparelho")
        checar(page.evaluate("[...document.querySelectorAll('.toast')].some(t => t.textContent.includes('Pedido enviado'))"), "teste pela nuvem respondeu")
        page.click("#notif-enable-btn")
        page.wait_for_function("pushSubscriptionActive === false", timeout=10000)
        esperar_fila_vazia(page)
        checar(len(db(page).get("push_assinaturas", [])) == 0 and page.evaluate("window.__fakeSub") is None, "desligar retira o cadastro do aparelho e do banco")

        print("\n== 20. Teclado do celular: barra de baixo some enquanto digita e volta ao fechar")
        page.evaluate("openPage('dashboard')")
        abrir_modal_tx(page)
        page.focus("#tx-desc")
        page.wait_for_function("document.body.classList.contains('keyboard-open')", timeout=3000)
        checar(page.evaluate("getComputedStyle(document.getElementById('bottom-nav')).visibility") == "hidden" and page.evaluate("getComputedStyle(document.getElementById('fab')).visibility") == "hidden", "com um campo em edição, barra e botão + ficam escondidos")
        page.evaluate("closeModalTx()")
        page.wait_for_function("!document.body.classList.contains('keyboard-open')", timeout=3000)
        checar(page.evaluate("document.activeElement === document.body") and page.evaluate("getComputedStyle(document.getElementById('bottom-nav')).visibility") == "visible", "fechar a janela solta o campo e a barra volta")
        page.evaluate("window.scrollTo(0, 99999); settleFixedElements()")
        page.wait_for_timeout(150)
        checar(page.evaluate("document.getElementById('bottom-nav').style.transform") == "" and page.evaluate("window.scrollY <= Math.max(0, document.documentElement.scrollHeight - window.innerHeight)"), "arrumação dos elementos fixos roda e deixa a rolagem numa posição válida")

        print("\n== 21. Banco pausado no Supabase: aviso claro e volta sozinho")
        banco = {"pausado": True}
        page.route("**/auth/v1/settings**", lambda r: r.abort() if banco["pausado"] else r.fulfill(status=200, content_type="application/json", body="{}"))
        page.evaluate("sessionStorage.setItem('mock-pausado', '1'); sessionStorage.setItem('gplan2:db_retry_ms', '700')")
        page.reload()
        page.wait_for_function("document.getElementById('settings-sync-text')?.textContent.includes('pausado')", timeout=15000)
        checar("Restore project" in txt(page, "#settings-sync-detail"), "status explica que o banco está pausado e o que fazer")
        checar(page.evaluate("State.transactions.length") > 0, "a cópia do aparelho continua visível")
        lancar(page, "1200", "Gás")
        checar(page.evaluate("queue.length") >= 1, "alteração feita com o banco pausado fica na fila")
        banco["pausado"] = False
        page.evaluate("sessionStorage.setItem('mock-pausado', '0')")
        page.wait_for_function("document.getElementById('live-indicator').classList.contains('ok') && State.transactions.some(t => t.description === 'Gás')", timeout=20000)
        esperar_fila_vazia(page)
        checar(any(r["description"] == "Gás" for r in db(page)["lancamentos"]), "quando o banco volta, o app recarrega sozinho e envia o que estava na fila")
        page.evaluate("sessionStorage.removeItem('gplan2:db_retry_ms')")
        page.unroute("**/auth/v1/settings**")

        print("\n== 22. Fila nunca descarta: banco restaurando espera; erro de dado vai para recusadas")
        page.evaluate("window.__mockWriteError = 'Project paused'")
        lancar(page, "7700", "Farmácia")
        page.wait_for_function("document.getElementById('settings-sync-text')?.textContent.includes('Tentando de novo')", timeout=10000)
        checar(page.evaluate("queue.length") == 1 and page.evaluate("queue[0].tentativas") >= 1, "com o banco respondendo 'Project paused', a alteração fica na fila (não é descartada)")
        checar("Project paused" in txt(page, "#settings-sync-detail"), "o status mostra o motivo")
        page.evaluate("window.__mockWriteError = null; flushQueue()")
        esperar_fila_vazia(page)
        checar(any(r["description"] == "Farmácia" for r in db(page)["lancamentos"]), "quando o banco volta, a alteração é enviada")
        page.evaluate("window.__mockFailNext = true")
        lancar(page, "3300", "Dado inválido")
        page.wait_for_function("rejected.length === 1", timeout=10000)
        checar(page.evaluate("queue.length") == 0 and not any(r["description"] == "Dado inválido" for r in db(page)["lancamentos"]), "erro de dado sai da fila e vai para recusadas")
        page.evaluate("openPage('settings')")
        page.click("[data-settings-tab='backup']")
        checar(page.is_visible("#rejected-card") and "1 alteração recusada" in txt(page, "#rejected-count") and "Dado inválido" in txt(page, "#rejected-list"), "cartão de recusadas mostra a alteração e o motivo")
        page.click("#rejected-card button:has-text('Tentar de novo')")
        esperar_fila_vazia(page)
        page.wait_for_function("rejected.length === 0", timeout=10000)
        checar(any(r["description"] == "Dado inválido" for r in db(page)["lancamentos"]) and not page.is_visible("#rejected-card"), "Tentar de novo reenvia e o cartão some")

        print("\n== 23. Pagamento e recebimento parcial")
        page.evaluate("openPage('dashboard')")
        lancar(page, "100000", "Dívida Parcial")
        esperar_fila_vazia(page)
        pai = [r for r in db(page)["lancamentos"] if r["description"] == "Dívida Parcial"][0]
        page.evaluate(f"editTransaction('{pai['id']}')")
        page.wait_for_selector("#modal-tx.active")
        checar(page.is_visible("#tx-partial-btn") and txt(page, "#tx-partial-btn").strip() == "Pagar uma parte", "despesa pendente mostra 'Pagar uma parte'")
        page.click("#tx-partial-btn")
        page.wait_for_selector("#modal-partial.active")
        page.type("#partial-amount", "40000")
        page.fill("#partial-date", "2026-12-05")
        page.click("#partial-ok")
        page.wait_for_function("!document.getElementById('modal-partial').classList.contains('active')")
        esperar_fila_vazia(page)
        linhas = [r for r in db(page)["lancamentos"] if r["description"] == "Dívida Parcial"]
        parte = [r for r in linhas if "_parcial_" in r["id"]]
        resto = [r for r in linhas if r["id"] == pai["id"]][0]
        checar(len(parte) == 1 and abs(parte[0]["amount"] - 400) < 0.01 and parte[0]["status"] == "paid" and parte[0]["data_pagamento"] == "2026-12-05", "parte de 400 gravada como paga em 05/12")
        checar(abs(resto["amount"] - 600) < 0.01 and resto["status"] == "pending", "o que falta (600) continua a pagar")
        page.evaluate("openPage('control'); switchControlTab('expense')")
        page.wait_for_timeout(200)
        checar("pago R$ 400,00 de R$ 1.000,00" in txt(page, "#control-expense-list").replace("\xa0", " "), "lista mostra 'pago R$ 400,00 de R$ 1.000,00'")
        checar("pagou uma parte" in txt(page, "#casa-historico") or page.evaluate("State.historico.some(h => h.acao === 'pagou parte')"), "atividade registra 'pagou uma parte'")
        page.evaluate(f"editTransaction('{parte[0]['id']}')")
        page.wait_for_selector("#modal-tx.active")
        checar(page.is_visible("#tx-partial-undo-btn") and not page.is_visible("#tx-partial-btn"), "a parte paga mostra 'Desfazer'")
        page.click("#tx-partial-undo-btn")
        page.wait_for_selector("#modal-confirm.active")
        page.click("#confirm-ok")
        esperar_fila_vazia(page)
        linhas = [r for r in db(page)["lancamentos"] if r["description"] == "Dívida Parcial"]
        checar(len(linhas) == 1 and abs(linhas[0]["amount"] - 1000) < 0.01 and linhas[0]["status"] == "pending", "desfazer devolve os 400 e volta a 1.000 a pagar")
        page.evaluate(f"editTransaction('{pai['id']}')")
        page.click("#tx-partial-btn")
        page.type("#partial-amount", "30000")
        page.click("#partial-ok")
        esperar_fila_vazia(page)
        page.evaluate(f"editTransaction('{pai['id']}')")
        page.click("#tx-partial-btn")
        page.type("#partial-amount", "70000")
        page.click("#partial-ok")
        esperar_fila_vazia(page)
        linhas = [r for r in db(page)["lancamentos"] if r["description"] == "Dívida Parcial"]
        resto = [r for r in linhas if r["id"] == pai["id"]][0]
        checar(len(linhas) == 2 and resto["status"] == "paid" and abs(resto["amount"] - 700) < 0.01, "pagar o que falta quita sem criar outra parte")
        page.evaluate("""document.querySelectorAll('.toast').forEach(t => t.remove());
          noticeBuffer.push(
            { table: 'lancamentos', eventType: 'INSERT', row: { id: 'x_parcial_1', type: 'income', amount: 250, description: 'Freela', status: 'paid', date: '2026-12-01' }, author: 'u2' },
            { table: 'lancamentos', eventType: 'UPDATE', row: { id: 'x', type: 'income', amount: 750, description: 'Freela', status: 'pending', date: '2026-12-01' }, author: 'u2' });
          flushNotices();""")
        aviso = page.evaluate("[...document.querySelectorAll('.toast')].map(t => t.textContent).join(' | ')").replace("\xa0", " ")
        checar("recebeu uma parte" in aviso and "faltam R$ 750,00" in aviso, f"aviso de tempo real: 'recebeu uma parte · faltam' ({aviso[:90]})")

        print("\n== 24. Parcelamento numerado")
        page.evaluate("openPage('dashboard')")
        abrir_modal_tx(page)
        page.click("#btn-expense")
        page.fill("#tx-amount", "")
        page.type("#tx-amount", "25000")
        page.fill("#tx-desc", "Geladeira")
        page.select_option("#tx-category", "home")
        page.fill("#tx-date", "2026-12-10")
        page.click("#installment-toggle")
        checar(page.is_visible("#installment-fields") and not page.evaluate("State.isRecurring"), "ligar 'Parcelado' mostra os campos e desliga a recorrência")
        page.fill("#tx-installments", "4")
        page.dispatch_event("#tx-installments", "input")
        checar("4 parcelas" in txt(page, "#installment-info") and "1.000,00" in txt(page, "#installment-info"), "aviso mostra 4 parcelas e o total")
        page.click("#form-tx button[type=submit]")
        page.wait_for_function("!document.getElementById('modal-tx').classList.contains('active')")
        esperar_fila_vazia(page)
        gel = sorted([r for r in db(page)["lancamentos"] if r["description"] == "Geladeira"], key=lambda r: r["date"])
        checar([r["parcela"] for r in gel] == [1, 2, 3, 4] and all(r["parcelas"] == 4 for r in gel), "4 lançamentos numerados de 1 a 4")
        checar([r["date"] for r in gel] == ["2026-12-10", "2027-01-10", "2027-02-10", "2027-03-10"] and len({r["recurring_id"] for r in gel}) == 1, "um por mês, na mesma série")
        page.evaluate("openPage('transactions'); updateTxFromInput('2026-12')")
        page.wait_for_timeout(200)
        checar("1/4" in txt(page, "#tx-list"), "dezembro mostra 1/4")
        page.evaluate("updateTxFromInput('2027-03')")
        page.wait_for_timeout(200)
        checar("4/4 · última" in txt(page, "#tx-list"), "março mostra 4/4 · última")
        page.evaluate(f"editTransaction('{gel[1]['id']}')")
        page.wait_for_selector("#modal-tx.active")
        info = txt(page, "#installment-info")
        checar("Parcela 2 de 4" in info and "Faltam 4" in info and not page.is_visible("#installment-fields"), f"editar a parcela 2 mostra a posição e o que falta ({info[:70]})")
        page.click("#form-tx button[type=submit]")
        page.wait_for_function("!document.getElementById('modal-tx').classList.contains('active')")
        esperar_fila_vazia(page)
        gel2 = [r for r in db(page)["lancamentos"] if r["id"] == gel[1]["id"]][0]
        checar(gel2["parcela"] == 2 and gel2["parcelas"] == 4 and gel2["recurring_id"] == gel[1]["recurring_id"], "salvar a parcela mantém a numeração")
        abrir_modal_tx(page)
        page.fill("#tx-amount", "")
        page.type("#tx-amount", "10000")
        page.fill("#tx-desc", "TV")
        page.select_option("#tx-category", "home")
        page.fill("#tx-date", "2026-12-15")
        page.click("#installment-toggle")
        page.fill("#tx-installments", "5")
        page.fill("#tx-installment-start", "3")
        page.click("#form-tx button[type=submit]")
        page.wait_for_function("!document.getElementById('modal-tx').classList.contains('active')")
        esperar_fila_vazia(page)
        tv = sorted([r for r in db(page)["lancamentos"] if r["description"] == "TV"], key=lambda r: r["date"])
        checar([r["parcela"] for r in tv] == [3, 4, 5] and all(r["parcelas"] == 5 for r in tv), "começar na parcela 3 de 5 cria só as que faltam (3, 4, 5)")
        abrir_modal_tx(page)
        page.click("#installment-toggle")
        page.click("#recurring-toggle")
        checar(page.evaluate("State.isRecurring && !State.isInstallment"), "ligar a recorrência desliga o parcelado")
        page.evaluate("closeModalTx()")
        page.evaluate("sessionStorage.setItem('mock-sem-colunas', JSON.stringify({ lancamentos: ['parcela', 'parcelas'] }))")
        page.reload()
        page.wait_for_function("document.getElementById('live-indicator').classList.contains('ok')", timeout=10000)
        page.wait_for_function("installmentsChecked === true", timeout=10000)
        abrir_modal_tx(page)
        checar(not page.is_visible("#installment-wrap"), "banco sem as colunas: a opção 'Parcelado' fica escondida")
        page.evaluate("closeModalTx()")
        page.evaluate("sessionStorage.removeItem('mock-sem-colunas')")
        page.reload()
        page.wait_for_function("document.getElementById('live-indicator').classList.contains('ok')", timeout=10000)

        print("\n== 25. 'Como está o mês' em forma de conta")
        page.evaluate("openPage('dashboard'); updateDashboardFromInput('2026-12')")
        page.wait_for_timeout(300)
        p = page.evaluate("buildMonthPicture('2026-12')")
        conta = txt(page, "#conta-mes-dashboard").replace("\xa0", " ")
        fmt = lambda v: f"{abs(v):,.2f}".replace(",", "X").replace(".", ",").replace("X", ".")
        linhas = db(page)["lancamentos"]
        mes_de = lambda r: str(r.get("data_pagamento") or r["date"])[:7]
        sinal = lambda r: r["amount"] if r["type"] == "income" else -r["amount"]
        caixa = round(sum(sinal(r) for r in linhas if r["status"] == "paid"), 2)
        antes = round(sum(sinal(r) for r in linhas if r["status"] == "pending" and mes_de(r) < "2026-12"), 2)
        no_mes = round(sum(sinal(r) for r in linhas if r["status"] == "pending" and mes_de(r) == "2026-12"), 2)
        checar(abs(p["cash"] - caixa) < 0.01, f"Dinheiro hoje = tudo o que já entrou menos tudo o que já saiu, de qualquer mês ({p['cash']} x {caixa})")
        checar(abs(p["end"] - (caixa + antes + no_mes)) < 0.01, "fim do mês = dinheiro hoje + em aberto antes + falta receber - falta pagar")
        checar(all(s in conta for s in ["Dinheiro hoje", "Falta receber em dezembro", "Falta pagar em dezembro", "no fim de dezembro"]), "Painel mostra a conta do mês")
        checar(fmt(p["cash"]) in conta and fmt(p["pendingIncome"]) in conta and fmt(p["pendingExpense"]) in conta and fmt(p["end"]) in conta, "valores da conta aparecem na tela")
        checar((p["beforeCount"] > 0) == ("Ainda em aberto até novembro" in conta), "mês futuro mostra o que ainda está em aberto antes dele")
        page.evaluate("openPage('reports'); updateReportFromInput('2026-12'); switchReportTab('summary')")
        page.wait_for_timeout(200)
        checar("no fim de dezembro" in txt(page, "#conta-mes-report"), "Resumo dos Relatórios mostra a mesma conta")
        page.evaluate("openPage('dashboard'); updateDashboardFromInput('2026-10')")
        page.wait_for_timeout(200)
        checar("Resultado de outubro" in txt(page, "#conta-mes-dashboard"), "mês que já passou mostra só o resultado dele")

        print("\n== 26. Abas reorganizadas: um mês só para todas")
        page.evaluate("openPage('transactions'); updateTxFromInput('2027-01')")
        page.wait_for_timeout(200)
        meses = page.evaluate("[State.dashboardCustomDate, State.txCustomDate, State.reportCustomDate, State.controlCustomDate, calDate].map(d => d.getFullYear() * 100 + d.getMonth() + 1)")
        checar(meses == [202701] * 5, f"mudar o mês nos Lançamentos muda todas as abas ({meses})")
        checar("Janeiro de 2027" in txt(page, "#page-transactions .month-bar-label"), "barra do mês mostra 'Janeiro de 2027'")
        page.evaluate("openPage('reports')")
        page.click("#page-reports .month-bar-btn[aria-label='Próximo mês']")
        page.wait_for_timeout(200)
        checar("Fevereiro de 2027" in txt(page, "#page-reports .month-bar-label") and page.evaluate("calDate.getMonth()") == 1, "seta da barra avança o mês em todas as abas")
        page.evaluate("calPrev()")
        checar(page.evaluate("State.reportCustomDate.getMonth()") == 0, "voltar o mês no Calendário volta nos Relatórios também")
        page.evaluate("openPage('dashboard'); updateDashboardFromInput('2026-12')")
        page.wait_for_timeout(300)
        checar(page.evaluate("document.querySelectorAll('[data-dashboard-tab]').length") == 0, "Início numa página só (sem as abas Visão/Análise/Ações)")
        prox = txt(page, "#dash-next-list")
        pend = page.evaluate("getMonthTransactions(State.dashboardCustomDate).filter(t => t.status === 'pending').length")
        checar((pend == 0 and page.is_visible("#dash-next-empty")) or (pend > 0 and ("Pagar" in prox or "Receber" in prox)), "Início mostra os próximos a pagar e receber com botão")
        checar(txt(page, "#bottom-nav .nav-item[data-page='dashboard']").strip() == "Início" and txt(page, "#bottom-nav .nav-item[data-page='transactions']").strip() == "Lançamentos", "barra de baixo: Início e Lançamentos")
        page.evaluate("setSharedMonth(new Date())")

        print("\n== 27. Fatura do cartão")
        page.evaluate("openPage('settings')")
        page.click("[data-settings-tab='accounts']")
        page.evaluate("openModalAccount()")
        page.wait_for_selector("#modal-account.active")
        page.fill("#account-name", "Nubank")
        page.select_option("#account-type", "Cartão de crédito")
        checar(page.is_visible("#account-close-day") and page.is_visible("#account-due-day"), "carteira do tipo cartão mostra 'fecha dia' e 'vence dia'")
        page.fill("#account-close-day", "3")
        page.fill("#account-due-day", "10")
        page.click("#modal-account button[type=submit]")
        esperar_fila_vazia(page)
        nub = [c for c in db(page)["contas"] if c["name"] == "Nubank"][0]
        checar(nub["dia_fechamento"] == 3 and nub["dia_vencimento"] == 10, "dias da fatura gravados no banco")
        checar("fecha dia 3, vence dia 10" in txt(page, "#settings-accounts-list"), "lista de carteiras mostra os dias da fatura")

        def compra(valor, desc, dia):
            abrir_modal_tx(page)
            page.click("#btn-expense")
            page.fill("#tx-amount", "")
            page.type("#tx-amount", valor)
            page.fill("#tx-desc", desc)
            page.select_option("#tx-category", "food")
            page.select_option("#tx-account", nub["id"])
            page.fill("#tx-date", dia)
            pag = page.input_value("#tx-pay-date")
            dica = txt(page, "#tx-pay-hint")
            page.click("#form-tx button[type=submit]")
            page.wait_for_function("!document.getElementById('modal-tx').classList.contains('active')")
            return pag, dica

        pag, dica = compra("12000", "Mercado cartão", "2026-12-02")
        checar(pag == "2026-12-10" and "fatura" in dica, f"compra em 02/12 (antes do fechamento) cai na fatura de 10/12 ({pag})")
        pag, _ = compra("5000", "Farmácia cartão", "2026-12-05")
        checar(pag == "2027-01-10", f"compra em 05/12 (depois do fechamento) cai na fatura de 10/01 ({pag})")
        pag, _ = compra("8000", "Posto cartão", "2026-11-28")
        checar(pag == "2026-12-10", f"compra em 28/11 cai na fatura de 10/12 ({pag})")
        esperar_fila_vazia(page)
        page.evaluate("setSharedMonth(new Date(2026, 11, 1)); openPage('control'); switchControlTab('expense'); filterControl('all')")
        page.wait_for_timeout(300)
        faturas = page.locator("#control-expense-list .fatura-row")
        checar(faturas.count() == 1 and "Fatura Nubank" in faturas.first.inner_text() and "200,00" in faturas.first.inner_text() and "2 compras" in faturas.first.inner_text(), "Controle de dezembro junta as 2 compras numa fatura de R$ 200,00")
        soltas = page.evaluate("[...document.querySelectorAll('#control-expense-list > .tx-item')].map(e => e.textContent).join(' | ')")
        checar("Mercado cartão" not in soltas and "Posto cartão" not in soltas, "as compras não aparecem soltas na lista")
        faturas.first.locator(".tx-item").first.click()
        page.wait_for_timeout(200)
        checar("Mercado cartão" in txt(page, "#control-expense-list .fatura-items"), "tocar na fatura mostra as compras")
        page.click("#control-expense-list .fatura-row button:has-text('Pagar fatura')")
        esperar_fila_vazia(page)
        rows = {r["description"]: r for r in db(page)["lancamentos"] if r["description"].endswith("cartão")}
        checar(rows["Mercado cartão"]["status"] == "paid" and rows["Posto cartão"]["status"] == "paid" and rows["Farmácia cartão"]["status"] == "pending", "pagar a fatura marca só as compras dela como pagas")
        checar("Paga" in txt(page, "#control-expense-list .fatura-row"), "fatura mostra 'Paga'")
        page.click("#control-expense-list .fatura-row button:has-text('Paga')")
        page.wait_for_selector("#modal-confirm.active")
        page.click("#confirm-ok")
        esperar_fila_vazia(page)
        rows = {r["description"]: r for r in db(page)["lancamentos"] if r["description"].endswith("cartão")}
        checar(rows["Mercado cartão"]["status"] == "pending" and rows["Posto cartão"]["status"] == "pending", "reabrir a fatura volta as compras para a pagar")
        page.evaluate("openPage('dashboard')")
        page.wait_for_timeout(200)
        checar("Fatura Nubank" in txt(page, "#dash-next-list"), "Início mostra a fatura nos próximos a pagar")
        page.evaluate("openPage('transactions')")
        page.wait_for_timeout(200)
        checar("fatura Nubank 10/12" in txt(page, "#tx-list"), "Lançamentos mostram em qual fatura cada compra está")
        page.evaluate(f"""document.querySelectorAll('.toast').forEach(t => t.remove());
          noticeBuffer.push(
            {{ table: 'lancamentos', eventType: 'UPDATE', row: {{ id: 'a', type: 'expense', amount: 120, description: 'Mercado', status: 'paid', account_id: '{nub['id']}', date: '2026-12-02' }}, author: 'u2' }},
            {{ table: 'lancamentos', eventType: 'UPDATE', row: {{ id: 'b', type: 'expense', amount: 80, description: 'Posto', status: 'paid', account_id: '{nub['id']}', date: '2026-11-28' }}, author: 'u2' }});
          flushNotices();""")
        aviso = page.evaluate("[...document.querySelectorAll('.toast')].map(t => t.textContent).join(' | ')").replace("\xa0", " ")
        checar("pagou a fatura Nubank" in aviso and "R$ 200,00" in aviso, f"aviso de tempo real 'pagou a fatura' ({aviso[:80]})")

        print("\n== 28. Dinheiro hoje igual ao banco")
        fmt = lambda v: f"{abs(v):,.2f}".replace(",", "X").replace(".", ",").replace("X", ".")
        caixa0 = page.evaluate("cashBalance()")
        for mes in ["2026-11", "2027-01", "2027-03"]:
            page.evaluate(f"openPage('dashboard'); updateDashboardFromInput('{mes}')")
            page.wait_for_timeout(150)
            if mes >= "2026-11":
                checar(fmt(caixa0) in txt(page, "#conta-mes-dashboard").replace("\xa0", " "), f"Dinheiro hoje é o mesmo olhando {mes}")
        futura = page.evaluate("State.transactions.find(t => t.type === 'expense' && t.status === 'pending' && effectiveDate(t) >= '2027-01-01')")
        page.evaluate(f"toggleTransactionStatus('{futura['id']}')")
        checar(abs(page.evaluate("cashBalance()") - (caixa0 - futura["amount"])) < 0.01, "pagar uma conta de outro mês desconta na hora do Dinheiro hoje")
        checar(abs(page.evaluate("buildMonthPicture('2026-11').cash") - (caixa0 - futura["amount"])) < 0.01, "e aparece igual no mês atual")
        page.evaluate(f"toggleTransactionStatus('{futura['id']}')")
        esperar_fila_vazia(page)
        page.evaluate("openPage('settings')")
        page.click("[data-settings-tab='accounts']")
        page.wait_for_timeout(150)
        d = db(page)
        principal = page.evaluate("State.accounts.find(a => !isCard(a)).id")
        so_pagos = round(sum((r["amount"] if r["type"] == "income" else -r["amount"]) for r in d["lancamentos"] if r["status"] == "paid" and (r.get("account_id") or principal) == principal), 2)
        carteiras = txt(page, "#settings-accounts-list").replace("\xa0", " ")
        checar(fmt(so_pagos) in carteiras, f"carteira mostra só o que já entrou e já saiu ({fmt(so_pagos)})")
        checar("250,00emaberto" in carteiras.replace(" ", "").replace("\n", ""),"cartão mostra a fatura em aberto (R$ 250,00)")
        page.evaluate("openPage('dashboard'); updateDashboardFromInput('2026-11')")
        page.wait_for_timeout(150)
        page.click("#conta-mes-dashboard .conta-acertar")
        page.wait_for_selector("#modal-ajuste.active")
        alvo = round(caixa0 + 123.45, 2)
        page.type("#ajuste-amount", str(int(round(alvo * 100))))
        checar("receita de R$ 123,45" in txt(page, "#ajuste-preview").replace("\xa0", " "), "prévia: vai lançar receita de R$ 123,45")
        page.click("#ajuste-ok")
        esperar_fila_vazia(page)
        aj = [r for r in db(page)["lancamentos"] if r["description"] == "Ajuste de saldo"]
        checar(len(aj) == 1 and aj[0]["type"] == "income" and abs(aj[0]["amount"] - 123.45) < 0.001 and aj[0]["status"] == "paid" and aj[0]["date"] == hoje, "Ajuste de saldo gravado: receita já recebida, hoje")
        checar(abs(page.evaluate("cashBalance()") - alvo) < 0.01, "Dinheiro hoje ficou igual ao valor informado")
        page.click("#conta-mes-dashboard .conta-acertar")
        page.wait_for_selector("#modal-ajuste.active")
        page.type("#ajuste-amount", str(int(round((alvo - 50) * 100))))
        checar("despesa de R$ 50,00" in txt(page, "#ajuste-preview").replace("\xa0", " "), "valor menor: vai lançar despesa de R$ 50,00")
        page.click("#ajuste-ok")
        esperar_fila_vazia(page)
        checar(abs(page.evaluate("cashBalance()") - (alvo - 50)) < 0.01, "Dinheiro hoje acompanha o valor menor")

        print("\n== 16. Sair da conta limpa a tela")
        page.evaluate("openPage('settings')")
        page.click("[data-settings-tab='casa']")
        page.click("[data-settings-panel='casa'] .text-expense")
        page.wait_for_selector("#auth-shell:not(.hidden)", timeout=10000)
        checar(page.evaluate("State.transactions.length") == 0, "estado zerado após sair")

        print("\n== Erros de JavaScript durante os testes")
        for e in erros_console:
            print("  ", e)
        checar(not erros_console, "nenhum erro de JavaScript")

        browser.close()
    httpd.shutdown()

    print("\n=========================================")
    if falhas:
        print(f"{len(falhas)} FALHA(S):")
        for f in falhas:
            print(" -", f)
        sys.exit(1)
    print("TUDO OK")


if __name__ == "__main__":
    main()
