((tool, a) => {
  const result = value => JSON.stringify({value: String(value)})
  try {
    const state = window.__clowderRefs ||= {prefix: crypto.getRandomValues(new Uint32Array(2)).join(""), next: 1, ids: new WeakMap(), nodes: new Map()}
    const el = a.Ref ? state.nodes.get(a.Ref) : null
    if (a.Ref && !el?.isConnected) throw Error('STALE_REF: take another snapshot')
    const text = () => document.body?.innerText || ''
    const press = (target, key) => {
      const parts = key.split('+'), k = parts.pop()
      if (parts.some(p => p !== 'Shift') || ['Tab','Control','Meta','Alt'].includes(k))
        throw Error('UNSUPPORTED: native key actions require the external Chrome extension')
      target.focus()
      const event = {key: k === 'Space' ? ' ' : k, bubbles: true, cancelable: true, shiftKey: parts.includes('Shift')}
      const allowed = target.dispatchEvent(new KeyboardEvent('keydown', event))
      try {
        if (allowed && k === 'Enter') {
          if (target.matches('button,a[href]')) target.click()
          else if (target.matches('input') && target.form) target.form.requestSubmit()
        }
      } finally {
        target.dispatchEvent(new KeyboardEvent('keyup', event))
      }
    }
    switch (tool) {
      case 'browser_snapshot': {
        const lines = [], root = el || document.body
        const limit = Math.min(a.MaxChars > 0 ? a.MaxChars : 60000, 60000)
        let size = 0
        if (!el) state.nodes.clear()
        else for (const [id, n] of state.nodes) if (!n.isConnected) state.nodes.delete(id)
        const walk = (node, depth) => {
          if (size >= limit || !node || node.hidden || node.matches('style,script,noscript,[aria-hidden=true]')) return
          const style = getComputedStyle(node)
          if (style.display === 'none' || style.visibility === 'hidden') return
          const interactive = node.matches('h1,h2,h3,h4,h5,h6,button,a[href],input,textarea,select,[tabindex],[contenteditable],[role=button],[role=link],[onclick]')
          const role = node.getAttribute('role') || ({A:'link', INPUT:['checkbox','radio'].includes(node.type)?node.type:'textbox', TEXTAREA:'textbox', SELECT:'combobox'})[node.tagName] || (/^H[1-6]$/.test(node.tagName)?'heading':node.localName)
          const label = node.getAttribute('aria-label') || Array.from(node.labels||[],l=>l.innerText).join(' ') || node.alt || node.placeholder ||
            (interactive ? node.innerText : Array.from(node.childNodes).filter(n=>n.nodeType===3).map(n=>n.textContent).join(' '))
          if (interactive || (!a.Interactive && label?.trim())) {
            if (!state.ids.has(node)) state.ids.set(node, 'e'+state.prefix+'0'+state.next++)
            const id = state.ids.get(node)
            state.nodes.set(id,node)
            const detail = node.matches('input[type=checkbox],input[type=radio]') ? ' checked='+node.checked :
              node.matches('input:not([type=password]):not([type=file]),textarea,select') ? ' value='+JSON.stringify(node.value.slice(0,500)) : ''
            const line = '  '.repeat(Math.min(depth,20))+'- '+role+' '+JSON.stringify((label||'').trim().slice(0,500))+detail+' [ref='+id+']'
            lines.push(line); size += line.length+1
          }
          for (const child of node.children) { if(size>=limit) break; walk(child,depth+1) }
        }
        walk(root,0)
        return result(lines.join('\n').slice(0,limit) + (size >= limit ? '\n... (truncated)' : ''))
      }
      case 'browser_click': {
        if (el) {
          el.scrollIntoView({block:'center'}); el.click()
          if (a.Double) {el.click(); el.dispatchEvent(new MouseEvent('dblclick',{bubbles:true,detail:2}))}
        } else if (typeof a.X === 'number' && typeof a.Y === 'number') {
          const target = document.elementFromPoint(a.X, a.Y)
          if (!target) throw Error('UNACTIONABLE: no element at coordinates ('+a.X+', '+a.Y+')')
          if (target.tagName === 'IFRAME' || target.tagName === 'FRAME') {
            throw Error('UNSUPPORTED: WKWebView cannot coordinate-click inside an iframe. Connect the external Chrome extension and use browser_tabs(action=use, browser=Chrome)')
          }
          const ev = {bubbles:true, cancelable:true, view:window, clientX:a.X, clientY:a.Y, button:0, buttons:1}
          const clicks = a.Double ? 2 : 1
          for (let i = 1; i <= clicks; i++) {
            target.dispatchEvent(new MouseEvent('mousedown', {...ev, detail:i}))
            target.dispatchEvent(new MouseEvent('mouseup', {...ev, buttons:0, detail:i}))
            target.dispatchEvent(new MouseEvent('click', {...ev, buttons:0, detail:i}))
          }
          if (a.Double) target.dispatchEvent(new MouseEvent('dblclick', {...ev, buttons:0, detail:2}))
        } else {
          throw Error('BAD_ARGS: provide either ref or x and y coordinates')
        }
        break
      }
      case 'browser_type': {
        el.focus()
        if (el.disabled || el.readOnly) throw Error('Element is not editable')
        const prop = el.isContentEditable ? 'textContent' : 'value'
        if (!(prop in el)) throw Error('Element is not editable')
        const value = (a.Clear === false ? el[prop] : '') + a.Text
        const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el),prop)?.set
        if (setter) setter.call(el,value); else el[prop]=value
        el.dispatchEvent(new Event('input',{bubbles:true}))
        el.dispatchEvent(new Event('change',{bubbles:true}))
        if (a.Submit) press(el,'Enter')
        break
      }
      case 'browser_select':
        if (!a.Values.every(v=>Array.from(el.options).some(o=>o.value===v || o.label===v))) throw Error('Option not found')
        for (const o of el.options) o.selected = a.Values.includes(o.value)||a.Values.includes(o.label)
        for (const name of ['input','change']) el.dispatchEvent(new Event(name,{bubbles:true}))
        break
      case 'browser_hover':
        el.scrollIntoView({block:'center'})
        for (const name of ['mouseover','mouseenter','mousemove']) el.dispatchEvent(new MouseEvent(name,{bubbles:true}))
        break
      case 'browser_press': press(el||document.activeElement||document.body,a.Key); break
      case 'browser_scroll': {
        const n = a.Amount || 560, d = a.Direction
        if (el && !d && !a.Amount) el.scrollIntoView({block:'center'})
        else (el||window).scrollBy(...({up:[0,-n],left:[-n,0],right:[n,0]}[d]||[0,n]))
        break
      }
      case 'browser_evaluate': {
        const v = (0,eval)('('+a.Script+'\n)')
        const answer = typeof v==='function' ? v(el) : v
        if (answer?.then) throw Error('UNSUPPORTED: async evaluation requires the external Chrome extension')
        return result(JSON.stringify(answer) ?? 'null')
      }
      case 'browser_wait': return result((!a.Text||text().includes(a.Text)) && (!a.TextGone||!text().includes(a.TextGone)) && location.href.includes(a.URL))
      case 'browser_text': return result(text().slice(0,a.MaxChars>0?a.MaxChars:40000))
      default: throw Error('UNSUPPORTED: use the external Chrome extension')
    }
    return result('ok')
  } catch (e) { return JSON.stringify({error:String(e.message || e)}) }
})
