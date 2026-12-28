import { SYSTEM } from "../config/system.mjs"
import { simulateCompanyHealing } from "../helpers/rules.mjs"
import Utils from "../helpers/utils.mjs"

export default class CdgActor extends Actor {
  /** Tous les objets d'équipement, quel que soit le sous-type. */
  get equipments() {
    return this.itemTypes.equipment
  }

  /** Les armes, équipées ou non. */
  get weapons() {
    return this.equipments.filter((item) => item.system.isWeapon)
  }

  /** Les armes actuellement tenues, utilisées par le combat à deux armes et les contrôles de duel. */
  get heldWeapons() {
    return this.weapons.filter((item) => item.system.equipped)
  }

  /** Deux armes compatibles avec le bonus d'initiative de l'escarmouche sont effectivement tenues. */
  get canDualWield() {
    return this.heldWeapons.length === 2 && !this.shield && this.heldWeapons.every((weapon) => SYSTEM.WEAPON_CATEGORIES[weapon.system.category]?.dualWield)
  }

  /** Bonus potentiel du combat à deux armes, déterminé par le rang de Sens du duel. */
  get dualWieldInitiativeBonus() {
    if (!this.canDualWield) return 0
    return SYSTEM.DUAL_WIELD_INITIATIVE_BONUS[this.system.skills?.sensDuels?.rank ?? 0] ?? 0
  }

  /**
   * L'armure portée. Un personnage n'en porte qu'une : s'il en a plusieurs d'équipées, la première
   * fait foi, et c'est à la fiche d'éviter d'en arriver là.
   */
  get armor() {
    return this.equipments.find((item) => item.system.isArmor && item.system.equipped) ?? null
  }

  /** Le bouclier porté, même règle que pour l'armure. */
  get shield() {
    return this.equipments.find((item) => item.system.isShield && item.system.equipped) ?? null
  }

  get arcanums() {
    return this.itemTypes.arcanum
  }

  get ascendance() {
    return this.itemTypes.ascendance[0] ?? null
  }

  /** Arcanums physiques : bonus passifs de +2 par rang. */
  get passiveArcanums() {
    return this.arcanums.filter((item) => item.system.isPassive)
  }

  get features() {
    return this.itemTypes.feature
  }

  get peuple() {
    return this.itemTypes.peuple[0] ?? null
  }

  get carriere() {
    return this.itemTypes.carriere[0] ?? null
  }

  /**
   * Nom du drapeau qui relie un objet accordé à l'origine qui l'a posé.
   *
   * Un drapeau plutôt qu'un champ de schéma : la provenance ne concerne que ce personnage-ci, et
   * `system.category` d'un trait dit d'où il vient *en général*, pas quel objet précis l'a accordé.
   * @type {string}
   */
  static GRANT_FLAG = "grantedBy"

  /**
   * Nom du drapeau qui relie un arcanum au bonus d'ascendance qui l'a monté d'un rang ou embarqué.
   *
   * Distinct de `GRANT_FLAG` : le bonus vise souvent un arcanum que la carrière a déjà accordé, et
   * réutiliser le même drapeau effacerait cette provenance — retirer la carrière laisserait alors
   * l'arcanum derrière elle.
   * @type {string}
   */
  static ASCENDANCE_BONUS_FLAG = "ascendanceBonus"

  /**
   * Drapeau posé sur un arcanum que le bonus d'ascendance a créé, et non seulement monté d'un rang :
   * au retrait du bonus, il faut alors le supprimer plutôt que le redescendre.
   */
  static ASCENDANCE_GRANTED_FLAG = "ascendanceGranted"

  /**
   * Les objets que cette origine a accordés à ce personnage.
   * @param {CdgItem} origin Un objet de type `peuple` ou `carriere` embarqué.
   * @returns {CdgItem[]}
   */
  grantedBy(origin) {
    return this.items.filter((item) => item.getFlag(SYSTEM.PACKAGE_ID, CdgActor.GRANT_FLAG) === origin.id)
  }

  /**
   * Pose une origine sur le personnage et lui accorde ce qu'elle porte.
   *
   * Un peuple ou une carrière ne référence ses traits, arcanums et équipements que par UUID : c'est
   * ici qu'ils deviennent de vrais objets du personnage, chacun marqué de la provenance pour qu'on
   * sache les retirer ensemble.
   *
   * L'ajustement de caractéristique n'est **pas** appliqué ici : les objets de compendium portent
   * déjà un effet actif `transfer: true` sur `abilities.<x>.bonus`, et `system.abilityBonus` n'est
   * plus qu'un mémo pour l'assistant de création. Le lire doublerait le bonus.
   * Les choix faits dans l'assistant de création s'appliquent ici, avant que rien ne soit embarqué :
   * un objet écarté (l'option non retenue d'un choix « OU ») n'est ni créé ni référencé, et un
   * arcanum monté en personnalisation part directement à son rang. Les deux se désignent par l'UUID
   * de la référence de l'origine, jamais par le nom.
   * @param {CdgItem} item L'origine déposée, encore extérieure au personnage.
   * @param {Object} [options]
   * @param {boolean} [options.notifySuccess=true] Afficher le compte rendu de succès — l'assistant
   *   de création le tait, un peuple ou une carrière déposés à la main sur la fiche le montrent.
   * @param {Record<string, number>} [options.ranks] Le rang voulu, par UUID de référence.
   * @param {string[]} [options.exclude] Les UUID de référence à ne pas embarquer.
   * @returns {Promise<CdgItem|undefined>} L'origine embarquée.
   */
  async grantOrigin(item, { notifySuccess = true, ranks = {}, exclude = [] } = {}) {
    if (!SYSTEM.ORIGIN_TYPES.includes(item.type)) return
    const typeLabel = game.i18n.localize(`TYPES.Item.${item.type}`)

    // Un adversaire n'a ni identité, ni langues, ni rangs achetés : rien où poser une origine.
    if (this.type !== "character") return ui.notifications.warn(game.i18n.format("CDG.origin.notForAdversaire", { type: typeLabel }))

    const existing = this[item.type]
    if (existing) return ui.notifications.warn(game.i18n.format("CDG.origin.alreadyPresent", { type: typeLabel, name: existing.name }))

    const [origin] = await this.createEmbeddedDocuments("Item", [item.toObject()])
    if (!origin) return

    const details = []
    const created = []
    // Les identifiants des objets à embarquer, rangés par champ de l'origine, fixés avant la
    // création : `createEmbeddedDocuments` ne renvoie pas toujours ses documents dans l'ordre des
    // données reçues, et une correspondance par position rangeait alors un arcanum parmi
    // l'équipement de la carrière, et inversement.
    const createdIds = {}
    let missing = 0

    const groups = CdgActor.#grantGroups(item)
    for (const group of groups) {
      const ids = (createdIds[group.field] = [])
      for (const uuid of group.uuids) {
        if (exclude.includes(uuid)) continue
        const granted = await fromUuid(uuid)
        if (!granted) {
          missing++
          continue
        }
        // La référence et l'UUID du document résolu coïncident d'ordinaire ; l'appelant peut
        // désigner l'objet par l'un ou l'autre.
        if (exclude.includes(granted.uuid)) continue
        const data = granted.toObject()
        data._id = foundry.utils.randomID()
        const rank = ranks[uuid] ?? ranks[granted.uuid]
        if (Number.isInteger(rank)) data.system.rank = rank
        foundry.utils.setProperty(data, `flags.${SYSTEM.PACKAGE_ID}.${CdgActor.GRANT_FLAG}`, origin.id)
        created.push(data)
        ids.push(data._id)
      }
      if (ids.length > 0) details.push(game.i18n.format(group.label, { count: ids.length }))
    }
    if (created.length > 0) await this.createEmbeddedDocuments("Item", created, { keepId: true })

    // La copie de l'origine doit désormais référencer les objets qui viennent d'être embarqués,
    // jamais leurs modèles du monde ou du compendium. Chaque identifiant, imposé à la création,
    // retrouve son objet quel que soit l'ordre dans lequel ils ont été créés.
    const references = groups.map((group) => [`system.${group.field}`, createdIds[group.field].map((id) => this.items.get(id)?.uuid).filter((uuid) => uuid)])
    await origin.update(Object.fromEntries(references))

    const updates =
      item.type === SYSTEM.ITEM_TYPE.peuple ? this.#grantLanguages(item, details) : { ...this.#grantSkillRanks(item, details), ...this.#grantStartingMoney(item, details) }
    if (!foundry.utils.isEmpty(updates)) await this.update(updates)

    Utils.debug(
      "origins",
      `${typeLabel} ${item.name} posé sur ${this.name}${details.length ? ` : ${details.join(", ")}` : ""}${missing ? `, ${missing} référence(s) introuvable(s)` : ""}`,
      {
        objets: created.map((data) => `${data.name} (${data.type})`),
        miseAJour: updates,
      },
    )
    if (missing > 0) ui.notifications.warn(game.i18n.format("CDG.origin.missingGrant", { name: item.name, count: missing }))
    if (notifySuccess) {
      ui.notifications.info(
        details.length > 0
          ? game.i18n.format("CDG.origin.appliedWith", { name: item.name, details: details.join(", ") })
          : game.i18n.format("CDG.origin.applied", { name: item.name }),
      )
    }
    return origin
  }

  /**
   * Ce qu'une origine accorde, groupé pour pouvoir en rendre compte au joueur.
   * @param {CdgItem} item
   * @returns {{field: string, uuids: string[], label: string}[]}
   */
  static #grantGroups(item) {
    if (item.type === SYSTEM.ITEM_TYPE.peuple) return [{ field: "features", uuids: item.system.features, label: "CDG.origin.grantFeatures" }]
    return [
      { field: "arcanums", uuids: item.system.arcanums, label: "CDG.origin.grantArcanums" },
      { field: "equipments", uuids: item.system.equipments, label: "CDG.origin.grantEquipments" },
    ]
  }

  /**
   * Les langues du peuple s'ajoutent à celles déjà connues, sans jamais en retirer.
   * @param {CdgItem} item
   * @param {string[]} details Complété au passage, pour le message de fin.
   * @returns {Object} Mise à jour à appliquer, éventuellement vide.
   */
  #grantLanguages(item, details) {
    const languages = new Set(this.system.languages)
    const before = languages.size
    for (const language of item.system.languages) languages.add(language)
    if (languages.size === before) return {}
    details.push(game.i18n.format("CDG.origin.grantLanguages", { count: languages.size - before }))
    return { "system.languages": [...languages] }
  }

  /**
   * Les rangs de la carrière sont un plancher, pas une consigne : un rang que le personnage a monté
   * plus haut de lui-même n'est jamais rabaissé.
   * @param {CdgItem} item
   * @param {string[]} details Complété au passage, pour le message de fin.
   * @returns {Object} Mise à jour à appliquer, éventuellement vide.
   */
  #grantSkillRanks(item, details) {
    const updates = {}
    let raised = 0
    for (const entry of item.system.skills) {
      const current = this.system.skills[entry.skill]?.rank ?? 0
      if (entry.rank <= current) continue
      updates[`system.skills.${entry.skill}.rank`] = entry.rank
      raised++
    }
    if (raised > 0) details.push(game.i18n.format("CDG.origin.grantSkillRanks", { count: raised }))
    return updates
  }

  /**
   * Verse l'argent de départ de la carrière dans la bourse du personnage.
   *
   * Un versement, pas une valeur imposée : le personnage garde ce qu'il avait déjà, comme les
   * langues d'un peuple s'ajoutent à celles qu'il parlait.
   * @param {CdgItem} item
   * @param {string[]} details Complété au passage, pour le message de fin.
   * @returns {Object} Mise à jour à appliquer, éventuellement vide.
   */
  #grantStartingMoney(item, details) {
    const amount = item.system.startingMoney ?? 0
    if (amount <= 0) return {}

    details.push(game.i18n.format("CDG.origin.grantMoney", { amount }))
    return { "system.wealth.ducat": this.system.wealth.ducat + amount }
  }

  /**
   * Retire une origine et ce qu'elle avait accordé, après confirmation.
   *
   * Les langues et les rangs de compétence, eux, restent : rien ne distingue plus ce qui venait de
   * l'origine de ce que le personnage a gagné depuis. La confirmation le dit, plutôt que de laisser
   * croire à une annulation complète. L'argent de départ fait exception, mais à une condition
   * stricte — voir `#revokedStartingMoney`.
   * @param {CdgItem} item L'origine embarquée à retirer.
   * @returns {Promise<CdgItem[]|undefined>}
   */
  async revokeOrigin(item) {
    if (!SYSTEM.ORIGIN_TYPES.includes(item.type)) return

    const granted = this.grantedBy(item)
    const refund = this.#revokedStartingMoney(item)
    // Les noms sont saisis librement : échappés avant d'entrer dans le HTML de la confirmation.
    const name = foundry.utils.escapeHTML(item.name)
    const content =
      (granted.length > 0 ? game.i18n.format("CDG.origin.removeContent", { name, count: granted.length }) : game.i18n.format("CDG.origin.removeContentAlone", { name })) +
      (refund > 0 ? game.i18n.format("CDG.origin.removeMoney", { amount: refund }) : "")

    const confirmed = await foundry.applications.api.DialogV2.confirm({
      window: { title: game.i18n.format("CDG.origin.removeTitle", { type: game.i18n.localize(`TYPES.Item.${item.type}`) }) },
      content,
    })
    if (!confirmed) return

    Utils.debug("origins", `${item.name} retiré de ${this.name} : ${granted.length} objet(s) accordé(s) supprimé(s), ${refund} ducat(s) repris ; langues et rangs conservés`, {
      objets: granted.map((entry) => entry.name),
    })
    if (refund > 0) await this.update({ "system.wealth.ducat": this.system.wealth.ducat - refund })
    return this.deleteEmbeddedDocuments("Item", [item.id, ...granted.map((entry) => entry.id)])
  }

  /**
   * Retire une ascendance, après confirmation — comme `revokeOrigin`, mais le seul effet à
   * défaire est le bonus d'arcanum, pas une liste d'objets accordés.
   * @param {CdgItem} item L'ascendance embarquée à retirer.
   * @returns {Promise<CdgItem[]|undefined>}
   */
  async revokeAscendance(item) {
    if (item.type !== SYSTEM.ITEM_TYPE.ascendance) return

    const bumped = this.#ascendanceBonusItem(item)
    const name = foundry.utils.escapeHTML(item.name)
    const arcanum = bumped ? foundry.utils.escapeHTML(bumped.name) : ""
    const content = bumped
      ? bumped.getFlag(SYSTEM.PACKAGE_ID, CdgActor.ASCENDANCE_GRANTED_FLAG)
        ? game.i18n.format("CDG.origin.removeAscendanceGranted", { name, arcanum })
        : game.i18n.format("CDG.origin.removeAscendanceBumped", { name, arcanum })
      : game.i18n.format("CDG.origin.removeContentAlone", { name })

    const confirmed = await foundry.applications.api.DialogV2.confirm({
      window: { title: game.i18n.format("CDG.origin.removeTitle", { type: game.i18n.localize(`TYPES.Item.${item.type}`) }) },
      content,
    })
    if (!confirmed) return

    if (item.system.arcanumBonus) await this.updateArcanumBonus(item, item.system.arcanumBonus, "")
    return this.deleteEmbeddedDocuments("Item", [item.id])
  }

  /**
   * Pose une ascendance sur le personnage.
   *
   * Contrairement à un peuple ou une carrière, une ascendance n'accorde ni traits ni équipement :
   * seul son bonus d'arcanum (`updateArcanumBonus`) a un effet mécanique sur la fiche.
   * @param {CdgItem} item L'ascendance déposée, encore extérieure au personnage.
   * @param {Object} [options]
   * @param {string} [options.arcanumBonus] Le candidat choisi, inscrit sur la copie avant d'être
   *   appliqué ("" pour aucun). Sans cette option, c'est celui de l'objet déposé.
   * @returns {Promise<CdgItem[]|undefined>}
   */
  async grantAscendance(item, { arcanumBonus } = {}) {
    if (item.type !== SYSTEM.ITEM_TYPE.ascendance) return
    const typeLabel = game.i18n.localize(`TYPES.Item.${item.type}`)

    if (this.type !== "character") return ui.notifications.warn(game.i18n.format("CDG.origin.notForAdversaire", { type: typeLabel }))

    const existing = this.ascendance
    if (existing) return ui.notifications.warn(game.i18n.format("CDG.origin.alreadyPresent", { type: typeLabel, name: existing.name }))

    const data = item.toObject()
    if (arcanumBonus !== undefined) data.system.arcanumBonus = arcanumBonus
    const [ascendance] = await this.createEmbeddedDocuments("Item", [data])
    if (!ascendance) return

    if (ascendance.system.arcanumBonus) await this.updateArcanumBonus(ascendance, "", ascendance.system.arcanumBonus)
    return [ascendance]
  }

  /**
   * Défait l'ancien choix d'arcanum de l'ascendance, puis applique le nouveau.
   *
   * L'arcanum visé est soit déjà possédé (son rang est alors simplement augmenté), soit absent
   * (il est embarqué au rang minimum) — dans les deux cas un drapeau `ASCENDANCE_BONUS_FLAG` le
   * relie à l'ascendance, complété par `ASCENDANCE_GRANTED_FLAG` pour savoir, au retrait, s'il faut le
   * supprimer entièrement ou seulement lui rendre son rang d'avant.
   * @param {CdgItem} ascendance L'ascendance embarquée sur ce personnage.
   * @param {string} previousUuid Ancien `system.arcanumBonus`, ou "" s'il n'y en avait pas.
   * @param {string} nextUuid Nouveau `system.arcanumBonus`, ou "" pour ne rien appliquer.
   */
  async updateArcanumBonus(ascendance, previousUuid, nextUuid) {
    if (previousUuid) await this.#revertArcanumBonus(ascendance)
    if (nextUuid) await this.#grantArcanumBonus(ascendance, nextUuid)
  }

  /**
   * Augmente le rang de l'arcanum choisi s'il est déjà possédé, ou l'embarque au rang minimum.
   * @param {CdgItem} ascendance
   * @param {string} uuid UUID de l'arcanum choisi.
   */
  async #grantArcanumBonus(ascendance, uuid) {
    const source = await fromUuid(uuid)
    if (!source) return ui.notifications.warn(game.i18n.format("CDG.origin.missingGrant", { name: ascendance.name, count: 1 }))

    const existing = this.arcanums.find((arcanum) => arcanum.name === source.name)
    Utils.debug(
      "origins",
      `Ascendance ${ascendance.name} : arcanum ${source.name} ${existing ? `déjà possédé, rang ${existing.system.rank} → ${existing.system.rank + 1}` : `embarqué au rang ${SYSTEM.ARCANUM_MIN_RANK}`}`,
    )
    if (existing) {
      if (existing.system.rank >= SYSTEM.ARCANUM_MAX_RANK) return ui.notifications.warn(game.i18n.format("CDG.origin.arcanumBonusCapped", { name: existing.name }))
      await existing.update({ "system.rank": existing.system.rank + 1 })
      return existing.setFlag(SYSTEM.PACKAGE_ID, CdgActor.ASCENDANCE_BONUS_FLAG, ascendance.id)
    }

    const data = source.toObject()
    data.system.rank = SYSTEM.ARCANUM_MIN_RANK
    foundry.utils.setProperty(data, `flags.${SYSTEM.PACKAGE_ID}.${CdgActor.ASCENDANCE_BONUS_FLAG}`, ascendance.id)
    foundry.utils.setProperty(data, `flags.${SYSTEM.PACKAGE_ID}.${CdgActor.ASCENDANCE_GRANTED_FLAG}`, true)
    return this.createEmbeddedDocuments("Item", [data])
  }

  /**
   * Défait le bonus d'arcanum posé par cette ascendance : supprime l'arcanum s'il avait été créé
   * pour l'occasion, ou lui rend simplement son rang d'avant s'il était déjà possédé.
   * @param {CdgItem} ascendance
   */
  async #revertArcanumBonus(ascendance) {
    const bumped = this.#ascendanceBonusItem(ascendance)
    if (!bumped) return
    const granted = bumped.getFlag(SYSTEM.PACKAGE_ID, CdgActor.ASCENDANCE_GRANTED_FLAG)
    Utils.debug(
      "origins",
      `Ascendance ${ascendance.name} : bonus d'arcanum défait, ${bumped.name} ${granted ? "supprimé" : `ramené au rang ${Math.max(SYSTEM.ARCANUM_MIN_RANK, bumped.system.rank - 1)}`}`,
    )
    if (granted) return this.deleteEmbeddedDocuments("Item", [bumped.id])
    await bumped.update({ "system.rank": Math.max(SYSTEM.ARCANUM_MIN_RANK, bumped.system.rank - 1) })
    return bumped.unsetFlag(SYSTEM.PACKAGE_ID, CdgActor.ASCENDANCE_BONUS_FLAG)
  }

  /**
   * L'arcanum que le bonus de cette ascendance a monté ou embarqué, s'il y en a un.
   * @param {CdgItem} ascendance
   * @returns {CdgItem|undefined}
   */
  #ascendanceBonusItem(ascendance) {
    return this.items.find((item) => item.getFlag(SYSTEM.PACKAGE_ID, CdgActor.ASCENDANCE_BONUS_FLAG) === ascendance.id)
  }

  /**
   * L'argent de départ à reprendre au retrait d'une carrière — rien, la plupart du temps.
   *
   * On ne le reprend que si la bourse vaut exactement ce que la carrière avait versé : le
   * personnage n'a alors ni dépensé ni gagné depuis, et poser puis retirer une carrière ne doit
   * pas laisser de trace. Dès que le montant a bougé, on n'y touche plus — impossible de dire ce
   * qui, dans cette bourse, venait encore de la carrière.
   * @param {CdgItem} item
   * @returns {number} Un nombre de ducats, 0 s'il n'y a rien à reprendre.
   */
  #revokedStartingMoney(item) {
    const amount = item.system.startingMoney ?? 0
    if (amount <= 0) return 0
    // Seul un personnage a une bourse : le retrait passe aussi par les fiches d'adversaire.
    return this.system.wealth?.ducat === amount ? amount : 0
  }

  /**
   * Les réserves permettent-elles de se dépasser ? Vérifié à part de la dépense (`spendPush`) pour
   * une confrontation, qui ne paie qu'une fois le jet retenu par le Meneur.
   * @returns {boolean} `false`, avec un avertissement, si une réserve est déjà à 1 ou moins.
   */
  checkPush() {
    const abilities = Object.values(this.system.constructor.ABILITIES)
    const drained = abilities.filter((ability) => this.system.abilities[ability.id].value <= 1)
    if (drained.length === 0) return true

    const names = drained.map((ability) => game.i18n.localize(ability.label)).join(", ")
    ui.notifications.warn(game.i18n.format("CDG.roll.notif.cannotPush", { abilities: names }))
    return false
  }

  /**
   * Se dépasser (p. 43) : un point de chacune des trois réserves, sans qu'aucune puisse tomber à
   * zéro. Le triptyque suit le type d'acteur — Corps/Vivacité/Esprit pour un combattant,
   * Effectifs/Logistique/Moral pour une compagnie.
   *
   * Seul endroit qui porte ce coût : le test isolé (`CdgRoll`) comme chaque sous-jet de
   * confrontation (`CdgConfrontation`) passent par ici.
   * @returns {Promise<boolean>} `false`, avec un avertissement, si une réserve est déjà à 1 ou moins.
   */
  async spendPush() {
    if (!this.checkPush()) return false

    const updates = {}
    for (const ability of Object.values(this.system.constructor.ABILITIES)) updates[`system.abilities.${ability.id}.value`] = this.system.abilities[ability.id].value - 1
    await this.update(updates)
    return true
  }

  /** @override */
  getRollData() {
    return this.system.getRollData?.() ?? {}
  }

  /**
   * Coche une case de blessure en tenant compte du débordement (p. 45-46) : si toutes les cases du
   * niveau demandé sont déjà cochées, la blessure est surclassée au niveau supérieur — jusqu'à
   * mortelle, qui ne déborde nulle part. Libère aussi une case précédemment appliquée (un
   * dépassement tardif peut changer la gravité retenue), dans la même mise à jour.
   *
   * Le calcul se fait sur une copie clonée des blessures avant d'écrire quoi que ce soit : la case
   * libérée par `previousLevelId` doit compter comme de la place disponible pour `newLevelId` avant
   * de décider s'il y a débordement — sinon un recalcul après un dépassement tardif, à gravité
   * inchangée, surclasserait à tort une case qu'on est justement en train de libérer.
   * @param {string|null} previousLevelId Niveau réellement coché à libérer (déjà résolu, débordement compris).
   * @param {string|null} newLevelId Niveau de blessure demandé à cocher.
   * @returns {Promise<string|null>} Le niveau réellement coché pour `newLevelId`, à mémoriser par
   *   l'appelant pour pouvoir le libérer au prochain recalcul ; `null` si rien n'a pu être coché
   *   (toutes les cases jusqu'à mortelle étaient déjà pleines) ou si `newLevelId` était `null`.
   */
  async applyWoundOverflow(previousLevelId, newLevelId) {
    const wounds = foundry.utils.deepClone(this.system.wounds)
    if (previousLevelId) wounds[previousLevelId].value = Math.max(0, wounds[previousLevelId].value - 1)

    let appliedLevelId = null
    let start = -1
    if (newLevelId) {
      const levels = SYSTEM.WOUND_LEVELS_ORDERED
      start = levels.findIndex((entry) => entry.id === newLevelId)
      for (let index = start; index !== -1 && index < levels.length && !appliedLevelId; index++) {
        const level = levels[index]
        if (wounds[level.id].value < wounds[level.id].max) appliedLevelId = level.id
      }
      if (appliedLevelId) wounds[appliedLevelId].value += 1
    }

    const updates = {}
    if (previousLevelId) updates[`system.wounds.${previousLevelId}.value`] = wounds[previousLevelId].value
    if (appliedLevelId) updates[`system.wounds.${appliedLevelId}.value`] = wounds[appliedLevelId].value
    // Plus aucune case libre, même mortelle : le modèle dit ce que cela écrit (une compagnie est dissoute).
    const overflow = !appliedLevelId && newLevelId && start >= 0 ? this.system._woundOverflowUpdates() : {}
    Object.assign(updates, overflow)
    Utils.debug(
      "wounds",
      `${this.name} : blessure ${newLevelId ?? "aucune"} demandée${appliedLevelId && appliedLevelId !== newLevelId ? `, débordement jusqu'à ${appliedLevelId}` : ""}${newLevelId && !appliedLevelId ? ", aucune case libre" : ""}${previousLevelId ? `, ${previousLevelId} libérée` : ""}${foundry.utils.isEmpty(overflow) ? "" : `, ${Object.keys(overflow).join(", ")}`}`,
      updates,
    )
    if (!foundry.utils.isEmpty(updates)) await this.update(updates)
    return appliedLevelId
  }

  /**
   * Applique un plan de guérison de compagnie préparé depuis une carte de jet.
   * Chaque opération vise une blessure existante et l'améliore d'un ou deux crans ; une destination
   * pleine invalide tout le plan, sans écriture partielle.
   * @param {{level: string, steps: number}[]} operations
   * @returns {Promise<boolean>}
   */
  async applyCompanyHealing(operations) {
    if (this.type !== "compagnie" || !Array.isArray(operations) || operations.length === 0) return false

    const wounds = simulateCompanyHealing(this.system.wounds, operations)
    Utils.debug("wounds", `${this.name} : guérison ${wounds ? "appliquée" : "rejetée (destination pleine)"}`, operations)
    if (!wounds) return false

    const updates = Object.fromEntries(Object.keys(SYSTEM.WOUND_LEVELS).map((id) => [`system.wounds.${id}.value`, wounds[id].value]))
    await this.update(updates)
    return true
  }

  /**
   * Remet à zéro les compteurs qui ne valent que pour un round : esquives utilisées et parade.
   * Appelé à chaque fin de round par CdgCombat.
   * @returns {Promise<CdgActor|undefined>}
   */
  async resetRoundCounters() {
    if (this.system.combat === undefined) return
    if (this.system.combat.dodgesUsed === 0 && !this.system.combat.parryUsed) return
    return this.update({ "system.combat.dodgesUsed": 0, "system.combat.parryUsed": false })
  }

  /**
   * Décompte une défense du round, une fois son jet lancé : une esquive de plus, ou la parade, qui
   * ne sert qu'une fois.
   *
   * Le compteur d'esquives est relu au moment d'écrire, et non à l'ouverture de la fenêtre de jet :
   * une autre esquive a pu être décomptée entre-temps.
   * @param {"dodge"|"parry"} method
   * @returns {Promise<CdgActor|undefined>}
   */
  async consumeDefense(method) {
    const combat = this.system.combat
    if (!combat) return
    if (method === SYSTEM.DEFENSES.dodge.id) return this.update({ "system.combat.dodgesUsed": combat.dodgesUsed + 1 })
    if (method === SYSTEM.DEFENSES.parry.id) return this.update({ "system.combat.parryUsed": true })
  }

  /**
   * Applique le repos de fin de journée : chaque réserve regagne le nombre de points correspondant
   * au confort du repos, sans dépasser son maximum.
   *
   * `restBonus` se cumule au confort du repos, réserve par réserve : c'est par lui que le trait
   * orque Infatigable rend un point de Corps de plus, sans rien changer à la Vivacité ni à l'Esprit.
   * @param {string} conditionId Un identifiant de SYSTEM.REST_CONDITIONS.
   * @returns {Promise<CdgActor|undefined>}
   */
  async rest(conditionId) {
    const condition = SYSTEM.REST_CONDITIONS[conditionId]
    if (!condition) return

    const updates = {}
    for (const abilityId of Object.keys(this.system.abilities)) {
      const pool = this.system.abilities[abilityId]
      updates[`system.abilities.${abilityId}.value`] = Math.min(pool.max, pool.value + condition.recovery + pool.restBonus)
    }
    Utils.debug("wounds", `${this.name} : repos ${conditionId}, +${condition.recovery} par réserve, plus son bonus de repos`, updates)
    return this.update(updates)
  }
}
